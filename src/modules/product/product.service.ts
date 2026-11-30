import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mongo } from 'mongoose';
import slugify from 'slugify';
import { IMulterFile, IPaginate, IProduct } from 'src/common/interfaces';
import { BrandRepo, CategoryRepo, ProductRepo } from 'src/common/repository';

import {
  fileFieldValidation,
  verifyFileSignature,
} from 'src/common/utils/multer';
import { hydratedUserDocument } from 'src/models';
import { CreateProductDto } from './dto/create-product.dto';
import {
  UpdateProductDto,
  UpdateProductParamsDto,
} from './dto/update-product.dto';

import { UploadApiResponse } from 'cloudinary';
import { PaginationDto } from 'src/common/dto';
import { CloudinaryService } from 'src/common/services/cloudinary';

@Injectable()
export class ProductService {
  private readonly logger: Logger = new Logger(ProductService.name);

  constructor(
    private readonly cloudinary: CloudinaryService,
    private readonly brandRepo: BrandRepo,
    private readonly categoryRepo: CategoryRepo,
    private readonly productRepo: ProductRepo,
  ) {}
  async create(
    {
      name,
      description,
      stock,
      salePrice,
      originalPrice,
      brandId,
      categoryId,
      discountPercentage = 0,
    }: CreateProductDto,
    user: hydratedUserDocument,
    files: { image: IMulterFile[]; gallery?: IMulterFile[] },
  ): Promise<IProduct> {
    await this.checkProductDetails(brandId as string, categoryId as string);

    const finalPrice = Number(
      discountPercentage
        ? salePrice - (salePrice * discountPercentage) / 100
        : salePrice,
    ).toFixed(2);
    ///////// validating file buffer
    await verifyFileSignature(files.image[0], fileFieldValidation.image);
    const referenceId = randomUUID().slice(0, 12);
    const folder = `Products/${referenceId}`;

    const [mainResult, galleryResult] = await Promise.allSettled([
      this.cloudinary.uploadAsset({
        file: files.image?.[0],
        path: folder,
        type: 'upload', // public: product images are shown in the catalog
        resourceType: 'image',
      }),
      files.gallery?.length
        ? this.cloudinary.uploadMultipleAssets({
            files: files.gallery,
            path: `${folder}/gallery`,
            type: 'upload',
            resourceType: 'image',
          })
        : Promise.resolve<string[]>([]),
    ]);
    if (
      mainResult.status === 'rejected' ||
      galleryResult.status === 'rejected'
    ) {
      // log every failure (either upload, or both, can be the one that failed)
      for (const result of [mainResult, galleryResult]) {
        if (result.status === 'rejected') {
          this.logger.error(
            `Product asset upload failed (${referenceId})`,
            result.reason instanceof Error
              ? result.reason.stack
              : String(result.reason),
          );
        }
      }
      await this.removeProductAssets(referenceId);
      throw new BadRequestException('Failed to upload product assets');
    }
    const image = mainResult.value.public_id;
    const productGallery = galleryResult.value;
    const product = await this.productRepo
      .createOne({
        data: {
          name,
          description,
          stock,
          salePrice,
          originalPrice,
          finalPrice,
          brandId,
          categoryId,
          referenceId,
          image,
          gallery: productGallery,
          createdBy: user._id,
        },
      })
      .catch(async (error: unknown) => {
        // in case of a db error we delete the files uploaded
        await this.removeProductAssets(referenceId);
        throw error;
      });

    if (!product) {
      await this.removeProductAssets(referenceId);
      throw new BadRequestException('Failed to create product');
    }
    return product.toJSON();
  }
  private async deleteProductAttachments(
    image?: string,
    gallery: string[] = [],
  ) {
    const Keys = [image, ...gallery].filter((id): id is string => !!id);
    if (!Keys.length) return;
    try {
      await this.cloudinary.deleteMultipleAssets({ Keys });
    } catch (error) {
      // a failed cleanup shouldn't fail the request
      this.logger.error(
        'Failed to delete product assets',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
  async findAll({
    size,
    page,
    search,
  }: PaginationDto): Promise<IPaginate<IProduct>> {
    const result = await this.productRepo.paginate({
      page,
      limit: size,
      filter: {
        ...(search
          ? {
              $or: [
                { name: { $regex: search, options: 'i' } },
                { slug: { $regex: search, options: 'i' } },
                { description: { $regex: search, options: 'i' } },
              ],
            }
          : {}),
      },
      options: { populate: [{ path: 'createdBy' }] },
    });

    return result;
  }

  findOne(id: number) {
    return `This action returns a #${id} product`;
  }

  async update(
    { productId }: UpdateProductParamsDto,
    {
      brandId,
      categoryId,
      description,
      discountPercentage,
      name,
      originalPrice,
      removeGallery = [],
      salePrice,
      stock,
    }: UpdateProductDto,
    user: hydratedUserDocument,
    files?: { image?: IMulterFile[]; gallery?: IMulterFile[] },
  ) {
    await this.checkProductDetails(brandId as string, categoryId as string);
    // only look up brand/category when they're actually being changed
    const existingProduct = await this.productRepo.findOne({
      filter: { _id: productId, paranoid: false },
    });

    if (!existingProduct) {
      throw new NotFoundException('Failed to find a matching product');
    }

    // ---------- pricing ----------
    let pricing: Record<string, number> = {};
    if (originalPrice || discountPercentage || salePrice) {
      const original = Number(originalPrice ?? existingProduct.originalPrice);
      const discount = Number(
        discountPercentage ?? existingProduct.discountPercentage,
      );
      const sale = Number(salePrice ?? existingProduct.salePrice);

      if (sale < original) {
        throw new BadRequestException(
          "salePrice can't be less than originalPrice",
        );
      }
      pricing = {
        originalPrice: original,
        discountPercentage: discount,
        salePrice: sale,
        finalPrice: discount ? sale - (sale * discount) / 100 : sale,
      };
    }

    // ---------- uploads (Cloudinary) ----------
    const folder = `Products/${existingProduct.referenceId}`;
    let newImage: string | undefined;
    let newGallery: string[] = [];

    try {
      if (files?.image?.length) {
        const uploaded = await this.cloudinary.uploadAsset({
          file: files.image[0],
          path: folder,
        });
        newImage = uploaded.public_id;
      }

      if (files?.gallery?.length) {
        const results = await Promise.allSettled(
          files.gallery.map((file) =>
            this.cloudinary.uploadAsset({ file, path: `${folder}/gallery` }),
          ),
        );
        // keep whatever succeeded so it can be cleaned up if anything failed
        newGallery = results
          .filter(
            (r): r is PromiseFulfilledResult<UploadApiResponse> =>
              r.status === 'fulfilled',
          )
          .map((r) => r.value.public_id);

        if (results.some((r) => r.status === 'rejected')) {
          throw new Error('One or more gallery uploads failed');
        }
      }
    } catch (error) {
      await this.deleteProductAttachments(newImage, newGallery);
      this.logger.error('Cloudinary upload failed', error);
      throw new BadRequestException('Failed to upload product assets');
    }

    // ---------- update ----------
    const updatedProduct = await this.productRepo.findOneAndUpdate({
      filter: { _id: productId, paranoid: false },
      update: [
        {
          $set: {
            ...(name ? { name, slug: slugify(name) } : {}),
            ...(description ? { description } : {}),
            ...(brandId ? { brandId } : {}),
            ...(categoryId ? { categoryId } : {}),
            ...(stock !== undefined ? { stock } : {}),
            ...pricing,
            ...(newImage ? { image: newImage } : {}),
            ...(removeGallery.length || newGallery.length
              ? {
                  gallery: {
                    $setUnion: [
                      {
                        $setDifference: [
                          { $ifNull: ['$gallery', []] },
                          removeGallery,
                        ],
                      },
                      newGallery,
                    ],
                  },
                }
              : {}),
            updatedBy: user._id,
          },
        },
      ],
    });

    if (!updatedProduct) {
      // roll back only what this request uploaded
      await this.deleteProductAttachments(newImage, newGallery);
      throw new BadRequestException('Failed to update product');
    }

    // remove the assets that were replaced or removed
    await this.deleteProductAttachments(
      newImage ? existingProduct.image : undefined,
      removeGallery,
    );

    return updatedProduct.toJSON();
  }

  remove(id: number) {
    return `This action removes a #${id} product`;
  }
  private async removeProductAssets(referenceId: string): Promise<void> {
    try {
      await this.cloudinary.deleteFolderByPrefix({
        prefix: `Products/${referenceId}/`,
        type: 'upload',
        resourceTypes: ['image'],
      });
    } catch (error) {
      this.logger.error(
        `Failed to clean up assets for product ${referenceId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
  private async checkProductDetails(brandId: string, categoryId: string) {
    if (brandId || categoryId) {
      const [checkExistingBrandId, checkExistingCategoryId] = await Promise.all(
        [
          this.brandRepo.findOne({
            filter: { _id: mongo.ObjectId.createFromHexString(brandId) },
          }),
          this.categoryRepo.findOne({
            filter: { _id: mongo.ObjectId.createFromHexString(categoryId) },
          }),
        ],
      );

      if (!checkExistingBrandId) {
        throw new NotFoundException('Failed to find a matching brand');
      }

      if (!checkExistingCategoryId) {
        throw new NotFoundException('Failed to find a matching category');
      }
    }
  }
}

import { S3ServiceException } from '@aws-sdk/client-s3';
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
import { S3Service } from 'src/common/services';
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

import { PaginationDto } from 'src/common/dto';
import { CloudinaryService } from 'src/common/services/cloudinary';

@Injectable()
export class ProductService {
  private readonly logger: Logger = new Logger(ProductService.name);

  constructor(
    private readonly s3Service: S3Service,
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
    brandId = mongo.ObjectId.createFromHexString(brandId as string);
    categoryId = mongo.ObjectId.createFromHexString(categoryId as string);
    const [checkExistingBrandId, checkExistingCategoryId] = await Promise.all([
      this.brandRepo.findOne({
        filter: { _id: brandId },
      }),
      this.categoryRepo.findOne({
        filter: { _id: categoryId },
      }),
    ]);

    if (!checkExistingBrandId) {
      throw new NotFoundException('Failed to find a matching brand');
    }

    if (!checkExistingCategoryId) {
      throw new NotFoundException('Failed to find a matching category');
    }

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
  private async deleteProductAttachments(image?: string, gallery?: string[]) {
    try {
      const imageKeys: { Key: string }[] = [];
      if (image) {
        imageKeys.push({ Key: image });
      } else if (gallery?.length) {
        imageKeys.push(
          ...gallery.map((pGallery) => {
            return { Key: pGallery };
          }),
        );
      }
      await this.s3Service.deleteMultipleAssets({ Keys: imageKeys });
    } catch (error) {
      if (error instanceof S3ServiceException) {
        throw new BadRequestException(
          'Failed to delete multiple product assets',
        );
      } else {
        throw error;
      }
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
    if (brandId) {
      brandId = mongo.ObjectId.createFromHexString(brandId as string);
    }
    if (categoryId) {
      categoryId = mongo.ObjectId.createFromHexString(categoryId as string);
    }
    ///////////////////// checking existing product
    const existingProduct = await this.productRepo.findOne({
      filter: { _id: productId, paranoid: false },
    });
    if (!existingProduct) {
      throw new NotFoundException('Failed to find a matching product');
    }
    ///////////////////// checking existing brand and category
    const checkExistingBrandId = await this.brandRepo.findOne({
      filter: { _id: brandId },
    });
    if (!checkExistingBrandId) {
      throw new NotFoundException("Failed to find product's brand");
    }
    const checkExistingCategoryId = await this.categoryRepo.findOne({
      filter: { _id: categoryId },
    });
    if (!checkExistingCategoryId) {
      throw new NotFoundException("Failed to find product's category");
    }
    let finalPrice: number = existingProduct.finalPrice;
    //////////////// all values are strings
    if (originalPrice || discountPercentage || salePrice) {
      originalPrice ??= existingProduct.originalPrice;
      discountPercentage ??= existingProduct.discountPercentage;
      salePrice ??= existingProduct.salePrice;

      if (salePrice < originalPrice) {
        throw new BadRequestException(
          "salePrice can't be less than originalPrice",
        );
      }
      finalPrice = discountPercentage
        ? salePrice - (salePrice * discountPercentage) / 100
        : salePrice;
    }
    let image: string = existingProduct.image;
    if (files?.image?.length) {
      try {
        image = await this.s3Service.uploadAsset({
          file: files.image[0],
          path: `Products/${existingProduct.referenceId}`,
        });
      } catch (error) {
        if (error instanceof S3ServiceException) {
          throw new BadRequestException('Failed to upload product assets');
        } else {
          throw error;
        }
      }
    }
    let productGallery: string[] = existingProduct.gallery || [];
    if (files?.gallery?.length) {
      try {
        productGallery = await this.s3Service.uploadMultipleAssets({
          files: productGallery as unknown as IMulterFile[],
          path: `Products/${existingProduct.referenceId}/gallery`,
        });
      } catch (error) {
        if (error instanceof S3ServiceException) {
          throw new BadRequestException('Failed to upload product assets');
        } else {
          throw error;
        }
      }
    }
    const updatedProduct = await this.productRepo.findOneAndUpdate({
      filter: { _id: productId, paranoid: false },
      update: [
        {
          $set: {
            ...(name ? { name, slug: slugify(name) } : {}),
            ...(description ? { description } : {}),
            ...(brandId ? { brandId } : {}),
            ...(categoryId ? { categoryId } : {}),
            ...(stock ? { stock } : {}),
            discountPercentage,
            originalPrice,
            salePrice,
            finalPrice,
            image,
            // whenever we want to remove an old value and replace it with a newer one we use setUnion
            gallery: {
              $setUnion: [
                { $setDifference: ['$gallery', removeGallery] },
                productGallery,
              ],
            },
            updatedBy: user._id,
          },
        },
      ],
    });
    if (!updatedProduct) {
      await this.deleteProductAttachments(
        !files?.image?.length ? image : undefined,
        productGallery,
      );
      throw new BadRequestException('Failed to create product');
    }
    await this.deleteProductAttachments(
      files?.image?.length ? image : undefined,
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
}

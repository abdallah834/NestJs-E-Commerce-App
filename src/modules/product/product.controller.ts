import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Auth, User } from 'src/common/decorators';
import { PaginationDto } from 'src/common/dto';
import { RoleEnums } from 'src/common/enums';
import { CustomCacheInterceptor } from 'src/common/interceptors/cache.interceptor';
import { IMulterFile, IPaginate, IProduct } from 'src/common/interfaces';
import { ImageFieldsValidationPipe } from 'src/common/pipes/imageTypeValidation.pipe';
import { cloudMulter, fileFieldValidation } from 'src/common/utils/multer';
import type { hydratedUserDocument } from 'src/models';
import { CreateProductDto } from './dto/create-product.dto';
import {
  UpdateProductDto,
  UpdateProductParamsDto,
} from './dto/update-product.dto';
import { ProductService } from './product.service';

@Controller('product')
export class ProductController {
  constructor(private readonly productService: ProductService) {}
  ///////////////////////////////// Creating a product
  @Auth({ roles: [RoleEnums.ADMIN] })
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'image', maxCount: 1 },
        { name: 'gallery', maxCount: 3 },
      ],
      cloudMulter({ validation: fileFieldValidation.image }),
    ),
  )
  @Post('create')
  create(
    @Body() createProductDto: CreateProductDto,
    @User() user: hydratedUserDocument,
    @UploadedFiles(new ImageFieldsValidationPipe())
    files: { image: IMulterFile[]; gallery?: IMulterFile[] },
  ) {
    return this.productService.create(createProductDto, user, files);
  }

  ///////////////////////////////// Updating a product

  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'image', maxCount: 1 },
        { name: 'gallery', maxCount: 3 },
      ],
      cloudMulter({ validation: fileFieldValidation.image }),
    ),
  )
  @Auth({ roles: [RoleEnums.ADMIN] })
  @Patch(':productId')
  async update(
    @Param() params: UpdateProductParamsDto,
    @Body() updateProductBody: UpdateProductDto,
    @User() user: hydratedUserDocument,
    @UploadedFiles(new ImageFieldsValidationPipe())
    files?: { image?: IMulterFile[]; gallery?: IMulterFile[] },
  ) {
    return await this.productService.update(
      params,
      updateProductBody,
      user,
      files,
    );
  }
  ///////////////////////////////// Getting all products

  @UseInterceptors(CustomCacheInterceptor)
  @Throttle({ default: { limit: 300, ttl: 60000 } })
  @Get()
  async findAll(@Query() query: PaginationDto): Promise<IPaginate<IProduct>> {
    return await this.productService.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.productService.findOne(+id);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.productService.remove(+id);
  }
}

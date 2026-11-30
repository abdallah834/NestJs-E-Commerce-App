import { Module } from '@nestjs/common';
import { BrandRepo, CategoryRepo, ProductRepo } from 'src/common/repository';
import { CloudinaryModule } from 'src/common/services/cloudinary';
import { BrandModel, CategoryModel, ProductModel } from 'src/models';
import { ProductController } from './product.controller';
import { ProductResolver } from './product.resolver';
import { ProductService } from './product.service';

@Module({
  imports: [ProductModel, CategoryModel, BrandModel, CloudinaryModule],
  controllers: [ProductController],
  providers: [
    ProductService,
    CategoryRepo,
    BrandRepo,
    ProductRepo,
    ProductResolver,
  ],
})
export class ProductModule {}

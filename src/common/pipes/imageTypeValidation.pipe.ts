import {
  FileTypeValidator,
  Injectable,
  MaxFileSizeValidator,
  ParseFilePipe,
  PipeTransform,
} from '@nestjs/common';
import { IMulterFile } from '../interfaces';

@Injectable()
export class ImageFieldsValidationPipe implements PipeTransform {
  private readonly pipe = new ParseFilePipe({
    fileIsRequired: false,
    validators: [
      new MaxFileSizeValidator({ maxSize: 5 * 1024 * 1024 }),
      new FileTypeValidator({ fileType: /^image\/(jpeg|png)$/ }),
    ],
  });

  async transform(files: Record<string, IMulterFile[]> | undefined) {
    if (!files) return files;

    for (const fieldFiles of Object.values(files)) {
      await this.pipe.transform(fieldFiles); // throws 400 on the first invalid file
    }
    return files;
  }
}

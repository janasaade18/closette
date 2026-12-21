import { setDefaultAutoSelectFamilyAttemptTimeout } from 'net';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';

// Node tries IPv6 and IPv4 addresses in turn and gives each only 250 ms by
// default. On a slow connection every try can time out, and calls to Supabase
// fail with "fetch failed". Give each try longer.
setDefaultAutoSelectFamilyAttemptTimeout(2500);

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  app.enableCors();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());

  const config = new DocumentBuilder()
    .setTitle('Closette API')
    .setDescription(
      'Closette foot model: phone guides capture and uploads frames (markerless scale via device AR). This API plus the Python worker reconstruct the 3D foot for shoe-size fit and AR try-on. No physical calibration tools.',
    )
    .setVersion('0.1')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document);

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}
void bootstrap();

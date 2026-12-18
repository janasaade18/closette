import { Controller, Get, Param } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { BrandProductsService } from './brand-products.service';

@ApiTags('brands')
@Controller('brands/products')
export class BrandProductsController {
  constructor(private readonly products: BrandProductsService) {}

  @Get(':id/try-on')
  @ApiOperation({
    summary: 'Public necklace try-on payload',
    description:
      'Returns the transparent overlay URL and millimetre specs for a necklace whose try-on is enabled. Hidden products, other jewelry, and disabled try-on are rejected. No size recommendation.',
  })
  @ApiResponse({
    status: 200,
    description: 'Overlay URL, specs, and neck placement.',
  })
  @ApiResponse({
    status: 404,
    description:
      'Unknown id, inactive product, or inactive brand. code: product_not_found',
  })
  @ApiResponse({
    status: 422,
    description:
      'code not_a_necklace, try_on_disabled, or try_on_asset_missing',
  })
  @ApiResponse({
    status: 500,
    description: 'Unexpected storage or database error.',
  })
  tryOn(@Param('id') id: string) {
    return this.products.tryOn(id);
  }
}

import {
  Body, Controller, ForbiddenException, Get, Header, Inject, Param, ParseUUIDPipe, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { SessionGuard } from '../auth/session.guard.js';
import { CONFIGURATION, type Configuration } from '../config.js';
import { InventoryService } from './inventory.service.js';
import { ProductionCostsService } from './production-costs.service.js';

@Controller('workshops/:workshopId')
@UseGuards(SessionGuard)
export class InventoryController {
  constructor(
    @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(CONFIGURATION) private readonly config: Configuration,
    @Inject(ProductionCostsService) private readonly costs: ProductionCostsService,
  ) {}

  @Get('expense-categories')
  @Header('Cache-Control', 'no-store')
  categories(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    return this.inventory.listCategories(workshopId, request.session.userId!);
  }

  @Post('expense-categories')
  @Header('Cache-Control', 'no-store')
  createCategory(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.inventory.createCategory(workshopId, request.session.userId!, body);
  }

  @Get('expenses')
  @Header('Cache-Control', 'no-store')
  expenses(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    return this.inventory.listExpenses(workshopId, request.session.userId!);
  }

  @Post('expenses')
  @Header('Cache-Control', 'no-store')
  createExpense(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.inventory.createExpense(workshopId, request.session.userId!, body);
  }

  @Get('inventory/materials')
  @Header('Cache-Control', 'no-store')
  materials(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    return this.inventory.listMaterials(workshopId, request.session.userId!);
  }

  @Post('inventory/materials')
  @Header('Cache-Control', 'no-store')
  createMaterial(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.inventory.createMaterial(workshopId, request.session.userId!, body);
  }

  @Get('inventory/receipts')
  @Header('Cache-Control', 'no-store')
  receipts(@Req() request: Request, @Param('workshopId', ParseUUIDPipe) workshopId: string) {
    return this.inventory.listReceipts(workshopId, request.session.userId!);
  }

  @Post('inventory/receipts')
  @Header('Cache-Control', 'no-store')
  createReceipt(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.inventory.confirmReceipt(workshopId, request.session.userId!, body);
  }

  @Get('inventory/receipts/:receiptId')
  @Header('Cache-Control', 'no-store')
  receiptDetail(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('receiptId', ParseUUIDPipe) receiptId: string,
  ) {
    return this.inventory.receiptDetail(workshopId, request.session.userId!, receiptId);
  }

  @Post('inventory/receipts/:receiptId/payments')
  @Header('Cache-Control', 'no-store')
  createSupplierPayment(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('receiptId', ParseUUIDPipe) receiptId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.inventory.createSupplierPayment(workshopId, request.session.userId!, receiptId, body);
  }

  @Get('inventory/materials/:materialId/movements')
  @Header('Cache-Control', 'no-store')
  movements(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('materialId', ParseUUIDPipe) materialId: string,
  ) {
    return this.inventory.listMovements(workshopId, request.session.userId!, materialId);
  }

  @Post('inventory/materials/:materialId/adjustments')
  @Header('Cache-Control', 'no-store')
  adjustMaterial(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('materialId', ParseUUIDPipe) materialId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.inventory.adjustMaterial(workshopId, request.session.userId!, materialId, body);
  }

  @Get('orders/:orderId/production-costs')
  @Header('Cache-Control', 'no-store')
  productionCosts(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Query('page') page: unknown,
    @Query('pageSize') pageSize: unknown,
  ) {
    return this.costs.list(workshopId, request.session.userId!, orderId, page, pageSize);
  }

  @Post('orders/:orderId/production-costs')
  @Header('Cache-Control', 'no-store')
  createProductionCost(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.costs.create(workshopId, request.session.userId!, orderId, body);
  }

  @Post('orders/:orderId/production-costs/:costId/reverse')
  @Header('Cache-Control', 'no-store')
  reverseProductionCost(
    @Req() request: Request,
    @Param('workshopId', ParseUUIDPipe) workshopId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Param('costId', ParseUUIDPipe) costId: string,
    @Body() body: unknown,
  ) {
    this.requireOrigin(request);
    return this.costs.reverse(workshopId, request.session.userId!, orderId, costId, body);
  }

  private requireOrigin(request: Request): void {
    if (request.get('origin') !== this.config.frontendOrigin) throw new ForbiddenException('Invalid request origin');
  }
}

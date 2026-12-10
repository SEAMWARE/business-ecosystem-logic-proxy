import { Module } from '@nestjs/common';
import { TmfModule } from '../tmf.module';
import { ResourceController } from './resource.controller';
import { ResourceSpecifications } from './resource-specifications';

@Module({ imports: [TmfModule], controllers: [ResourceController], providers: [ResourceSpecifications] })
export class ResourceModule {}

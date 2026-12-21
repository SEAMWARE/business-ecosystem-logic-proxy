import { Module } from '@nestjs/common';
import { TmfModule } from '../tmf/tmf.module';
import { ContractManagerClient } from './contract-manager.client';
import { RemoteContractManagerResolver } from './remote-contract-manager';

/** The contract manager and the remote one that an organisation has chosen, for the modules that need to ask them. */
@Module({
    imports: [TmfModule],
    providers: [ContractManagerClient, RemoteContractManagerResolver],
    exports: [ContractManagerClient, RemoteContractManagerResolver]
})
export class ContractManagerModule {}

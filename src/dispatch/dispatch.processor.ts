import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DISPATCH_QUEUE, DispatchService } from './dispatch.service';

@Processor(DISPATCH_QUEUE, { concurrency: 25 })
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(private readonly dispatchService: DispatchService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === 'find-rider') {
      const { orderId, attempt = 1, excludedRiderIds = [] } = job.data;
      await this.dispatchService.executeFindRider(orderId, attempt, excludedRiderIds);
      return;
    }

    if (job.name === 'offer-timeout') {
      const { orderId, offerId, riderId, attempt = 1, excludedRiderIds = [] } = job.data;
      await this.dispatchService.executeOfferTimeout(
        orderId,
        offerId,
        riderId,
        attempt,
        excludedRiderIds,
      );
      return;
    }

    this.logger.warn(`Unknown dispatch job type: ${job.name}`);
  }
}
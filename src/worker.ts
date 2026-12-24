import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function bootstrapWorker() {
  const logger = new Logger('DispatchWorker');
  process.env.RUN_WORKER = 'true';

  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();

  const shutdown = async (signal: string) => {
    logger.log(`Received ${signal}; draining BullMQ dispatch worker...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  logger.log('Tomato Live BullMQ Dispatch Worker & Offline Sweeper started');
}

bootstrapWorker();
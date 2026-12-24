import { Controller, Get, Header, Redirect } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Public } from '../common/decorators/public.decorator';
import { DEMO_HTML } from './demo.html';

@Public()
@Controller()
export class DemoController {
  @Get('/')
  @Redirect('/docs', 302)
  getRoot() {}

  @Get(['demo', 'demo/'])
  @Header('Content-Type', 'text/html; charset=utf-8')
  getDemo(): string {
    const candidates = [
      join(process.cwd(), 'public', 'demo.html'),
      join(process.cwd(), 'public', 'demo', 'index.html'),
      join(__dirname, '..', '..', 'public', 'demo.html'),
    ];

    for (const filePath of candidates) {
      if (existsSync(filePath)) {
        return readFileSync(filePath, 'utf8');
      }
    }

    return DEMO_HTML;
  }
}
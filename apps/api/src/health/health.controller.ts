import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';

@Controller('health')
export class HealthController {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** Liveness — no tenant context, no database. */
  @Get()
  status(): { status: string; uptimeSeconds: number } {
    return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) };
  }

  /** Readiness — the runtime role must be able to connect. */
  @Get('ready')
  async ready(): Promise<{ status: string }> {
    const reachable = await this.db.ping().catch(() => false);
    if (!reachable) {
      throw new ServiceUnavailableException('database unreachable');
    }
    return { status: 'ready' };
  }
}

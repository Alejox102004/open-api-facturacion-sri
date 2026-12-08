import { Injectable } from '@nestjs/common';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { DatabaseService } from '../../database/database.service';

/**
 * Indicador de salud de la base de datos.
 * Terminus 12 eliminó la clase base `HealthIndicator` y `HealthCheckError`:
 * ahora se usa `HealthIndicatorService` y se devuelve `down()` (que sigue
 * produciendo un 503) en lugar de lanzar una excepción (que ahora daría 500).
 */
@Injectable()
export class DatabaseHealthIndicator {
  constructor(
    private readonly db: DatabaseService,
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {}

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    const indicator = this.healthIndicatorService.check(key);
    try {
      await this.db.query('SELECT 1');
      return indicator.up();
    } catch (e) {
      return indicator.down({ message: (e as Error).message });
    }
  }
}

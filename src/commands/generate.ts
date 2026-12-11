import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { generateMigrationName } from '../core/parser.js';
import { dialectForClient } from '../core/sql.js';
import { getTemplate, TEMPLATE_TYPES } from '../templates/index.js';
import type { MigraConfig, TemplateType } from '../types.js';

/** Write a new migration file from a template written for the configured client. */
export function generate(
  description: string,
  config: MigraConfig,
  templateType?: string
): void {
  const template = templateType || 'blank';

  if (!TEMPLATE_TYPES.includes(template as TemplateType)) {
    throw new Error(`Unknown template: ${template}. Available: ${TEMPLATE_TYPES.join(', ')}`);
  }

  const content = getTemplate(template as TemplateType, dialectForClient(config.client));
  if (content instanceof Error) throw content;

  const fileName = generateMigrationName(description);
  const filePath = join(config.migrationsDir, fileName);
  writeFileSync(filePath, content, 'utf-8');
  console.log(chalk.green(`  Created ${filePath}`));
}

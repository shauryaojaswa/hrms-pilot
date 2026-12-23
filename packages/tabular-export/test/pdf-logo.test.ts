import { describe, expect, it } from 'vitest';
import { renderTablePdf, type TabularModel } from '../src/index.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const baseModel: TabularModel = {
  companyName: 'Logo Co',
  title: 'Salary register 2026-11-01 to 2026-11-30',
  subtitle: 'Locked run',
  columns: [{ key: 'a', header: 'Code' }, { key: 'b', header: 'Net' }],
  rows: [{ a: 'E1', b: '100.00' }],
  footerLines: ['Run id: r1'],
};

describe('renderTablePdf with company logo', () => {
  it('embeds a PNG logo deterministically (byte-identical across renders)', async () => {
    const one = await renderTablePdf({ ...baseModel, logo: { bytes: new Uint8Array(PNG) } });
    const two = await renderTablePdf({ ...baseModel, logo: { bytes: new Uint8Array(PNG) } });
    expect(one.includes('/Subtype /Image')).toBe(true);
    expect(Buffer.compare(one, two)).toBe(0);
  });

  it('keeps no-logo PDF bytes unchanged from a model without logo and ignores non-image bytes', async () => {
    const plain1 = await renderTablePdf(baseModel);
    const plain2 = await renderTablePdf({ ...baseModel, logo: { bytes: new Uint8Array(Buffer.from('not an image')) } });
    expect(plain1.includes('/Subtype /Image')).toBe(false);
    expect(Buffer.compare(plain1, plain2)).toBe(0);
  });
});

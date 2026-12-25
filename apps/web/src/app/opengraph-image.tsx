import { ImageResponse } from 'next/og';

/**
 * The social preview image.
 *
 * Generated at request time rather than committed as a binary, so it always
 * matches the product name and description instead of drifting away from
 * them. `metadata` in the root layout points here.
 */
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'hrlance - payroll and HR for Indian SMEs';

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '72px',
          background: 'linear-gradient(135deg, #0b1220 0%, #16233c 55%, #1d3a63 100%)',
          color: '#f5f7fb',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div
            style={{
              fontSize: 28,
              letterSpacing: 6,
              opacity: 0.7,
              textTransform: 'uppercase',
            }}
          >
            Indian payroll
          </div>
          <div style={{ fontSize: 92, fontWeight: 700, marginTop: 16, lineHeight: 1.05 }}>
            hrlance
          </div>
          <div style={{ fontSize: 40, fontWeight: 400, marginTop: 20, opacity: 0.92, lineHeight: 1.25 }}>
            Payroll and HR for Indian SMEs
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 26, opacity: 0.82 }}>
          <div>Statutory payroll · payslips · attendance · leave</div>
          <div>Maker-checker approval · hash-chained audit · row-level security</div>
        </div>
      </div>
    ),
    size,
  );
}

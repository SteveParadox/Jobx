import { ImageResponse } from 'next/og';
import { brand } from '@/lib/config';

export const dynamic = 'force-dynamic';
export function GET() {
  return new ImageResponse(
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        padding: 72,
        background: brand.color,
        color: '#fffaf0',
        fontFamily: 'sans-serif',
      }}
    >
      <div style={{ display: 'flex', fontSize: 42 }}>{brand.name}.</div>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', fontSize: 76, fontWeight: 700 }}>
          Find your next direction.
        </div>
        <div style={{ display: 'flex', fontSize: 28, marginTop: 24 }}>
          Local jobs. Remote opportunities. Clear application routes.
        </div>
      </div>
      <div style={{ display: 'flex', fontSize: 24 }}>{new URL(brand.url).host}</div>
    </div>,
    { width: 1200, height: 630, headers: { 'Cache-Control': 'public, max-age=3600' } },
  );
}

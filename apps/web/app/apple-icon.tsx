import { ImageResponse } from 'next/og';

/** Ícone da tela inicial do iPhone (180x180), marca oficial sobre o fundo escuro. */
export const size = { width: 180, height: 180 };
export const contentType = 'image/png';

export default function AppleIcon() {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#08130f',
      }}
    >
      <svg viewBox="0 0 64 24" width="150" height="56">
        <path d="M6 12h44" fill="none" stroke="#3ecf9f" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="6" cy="12" r="2.2" fill="#3ecf9f" />
        <circle cx="17" cy="12" r="2.8" fill="#3ecf9f" />
        <circle cx="28" cy="12" r="3.4" fill="#3ecf9f" />
        <circle cx="39" cy="12" r="4.2" fill="#3ecf9f" />
        <circle cx="53" cy="12" r="5.5" fill="#3ecf9f" />
      </svg>
    </div>,
    size,
  );
}

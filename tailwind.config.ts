import type { Config } from 'tailwindcss';

export default {
  content: ['./app/**/*.{ts,tsx}'],
  // Preflight (Tailwind's global reset) would restyle the pay page and settings,
  // which have their own CSS. The dashboard gets a scoped reset in globals.css.
  corePlugins: { preflight: false },
  theme: {
    extend: {
      // Same tokens as globals.css, so light/dark follow the system setting everywhere.
      colors: {
        page: 'var(--bg)',
        card: 'var(--card)',
        ink: 'var(--text)',
        muted: 'var(--muted)',
        line: 'var(--line)',
        accent: 'var(--accent)',
        'on-accent': 'var(--accent-text)',
        warn: 'var(--warn)',
        'warn-soft': 'var(--warn-bg)',
      },
    },
  },
} satisfies Config;

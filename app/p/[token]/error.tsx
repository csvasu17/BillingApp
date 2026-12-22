'use client';

export default function PayPageError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="pay">
      <section className="pay-card">
        <p className="pay-label">Something went wrong</p>
        <p className="pay-note">We couldn&apos;t load this invoice. Please try again in a moment.</p>
        <button type="button" className="pay-button" onClick={reset} style={{ width: '100%', border: 0, cursor: 'pointer' }}>
          Try again
        </button>
      </section>
    </main>
  );
}

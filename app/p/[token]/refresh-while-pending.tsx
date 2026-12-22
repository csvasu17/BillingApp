'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * Re-renders the server page every few seconds (no navigation, no history
 * entries) until it leaves the pending state, which unmounts this component.
 * Gives up after maxTries so a missing webhook doesn't poll forever.
 */
export function RefreshWhilePending({
  message,
  giveUpMessage,
  everyMs = 4000,
  maxTries = 15,
}: {
  message: string;
  giveUpMessage: string;
  everyMs?: number;
  maxTries?: number;
}) {
  const router = useRouter();
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (tries >= maxTries) return;
    const timer = setTimeout(() => {
      router.refresh();
      setTries((n) => n + 1);
    }, everyMs);
    return () => clearTimeout(timer);
  }, [tries, maxTries, everyMs, router]);

  const done = tries >= maxTries;
  return (
    <p className="pay-note" aria-live="polite">
      {!done && <span className="pay-spinner" aria-hidden="true" />}
      {done ? giveUpMessage : message}
    </p>
  );
}

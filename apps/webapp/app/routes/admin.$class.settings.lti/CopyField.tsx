import { useState } from 'react';
import { Button } from '@classmoji/ui-components';

/** A read-only value with a Copy button, as the LTI setup screen shows its URLs. */
export function CopyField({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="mb-1 text-sm font-medium text-ink-1">{label}</div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          readOnly
          value={value}
          aria-label={label}
          onFocus={event => event.currentTarget.select()}
          className="min-w-0 flex-1 truncate rounded-lg bg-paper px-3 py-1.5 font-mono text-sm text-ink-1 ring-1 ring-line"
        />
        <Button
          onClick={() => {
            navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {hint && <div className="mt-1 text-xs text-ink-3">{hint}</div>}
    </div>
  );
}

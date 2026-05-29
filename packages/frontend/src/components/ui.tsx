/**
 * Windows 95 Noir UI primitives.
 *
 * Small, composable building blocks that carry the whole aesthetic so the rest
 * of the app stays congruent: beveled Windows, chunky Buttons, inset Wells, and
 * TitleBars — all drained into the monochrome `mist` palette.
 */

import type { ButtonHTMLAttributes, PropsWithChildren, ReactNode } from "react";

function cx(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/** A Win95 application window with a title bar. */
export function Window({
  title,
  actions,
  className,
  children,
}: PropsWithChildren<{
  title: string;
  actions?: ReactNode;
  className?: string;
}>) {
  return (
    <div className={cx("bevel-out bg-chrome flex flex-col", className)}>
      <TitleBar title={title} actions={actions} />
      <div className="flex min-h-0 flex-1 flex-col p-1">{children}</div>
    </div>
  );
}

function TitleBar({
  title,
  actions,
}: {
  title: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between bg-mist-800 px-2 py-1">
      <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-mist-50">
        {title}
      </span>
      <div className="flex items-center gap-1">{actions}</div>
    </div>
  );
}

export function Button({
  className,
  active,
  busy,
  disabled,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  active?: boolean;
  busy?: boolean;
}) {
  // A busy button is non-interactive but reads as "working" (pressed, full
  // contrast, animated stripes) rather than disabled/greyed.
  const pressed = active || busy;
  return (
    <button
      type="button"
      disabled={disabled || busy}
      aria-busy={busy}
      className={cx(
        "min-h-[28px] px-4 py-1",
        "font-mono text-[11px] uppercase tracking-wider",
        "select-none",
        busy
          ? "busy-stripes cursor-progress text-ink"
          : "bg-chrome-face text-ink cursor-pointer",
        "active:bevel-in",
        "disabled:cursor-default",
        // genuine disabled (not busy): engraved Win95 look, but legible.
        !busy && "disabled:text-mist-700 disabled:[text-shadow:1px_1px_0_#fff]",
        pressed ? "bevel-in" : "bevel-out",
        className,
      )}
      {...props}
    />
  );
}

export function Panel({
  className,
  children,
}: PropsWithChildren<{ className?: string }>) {
  return (
    <div className={cx("bevel-out bg-chrome p-2", className)}>{children}</div>
  );
}

export function Field({
  label,
  children,
}: PropsWithChildren<{ label: string }>) {
  return (
    <label className="flex flex-col gap-1">
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-dim">
        {label}
      </span>
      {children}
    </label>
  );
}

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={cx(
        "bevel-field bg-well px-2 py-1 text-ink",
        "font-mono text-[12px] outline-none",
        "focus:outline focus:outline-1 focus:outline-mist-700",
        props.className,
      )}
    />
  );
}

export function TextArea(
  props: React.TextareaHTMLAttributes<HTMLTextAreaElement>,
) {
  return (
    <textarea
      {...props}
      className={cx(
        "bevel-field resize-none bg-well px-2 py-1 text-ink",
        "font-mono text-[12px] outline-none",
        "focus:outline focus:outline-1 focus:outline-mist-700",
        props.className,
      )}
    />
  );
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cx(
        "bevel-field bg-well px-2 py-1 text-ink",
        "font-mono text-[12px] outline-none",
        "focus:outline focus:outline-1 focus:outline-mist-700",
        props.className,
      )}
    />
  );
}

/** A Win95 modal confirm dialog rendered over a dimmed backdrop. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel = "OK",
  cancelLabel = "Cancel",
  danger,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-mist-950/40"
      // Click outside to cancel.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <Window title={title} className="w-80">
        <div className="flex flex-col gap-3 p-2">
          <div className="font-mono text-[12px] text-ink">{message}</div>
          <div className="flex justify-end gap-2">
            <Button onClick={onCancel}>{cancelLabel}</Button>
            <Button
              busy={busy}
              onClick={onConfirm}
              className={danger ? "text-[11px]" : undefined}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </Window>
    </div>
  );
}

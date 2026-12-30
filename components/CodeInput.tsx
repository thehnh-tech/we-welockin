"use client";

// Six boxes for a code received by email. One real field lies over them, so
// pasting, the code suggested above the keyboard and corrections all work the
// way they do in any other field.

export const CODE_LENGTH = 6;

export default function CodeInput({
  value,
  onChange,
  onComplete,
  disabled = false,
  invalid = false,
  label,
}: {
  value: string; // digits only
  onChange: (digits: string) => void;
  onComplete: (digits: string) => void; // last digit typed, or Enter
  disabled?: boolean;
  invalid?: boolean;
  label: string;
}) {
  const next = Math.min(value.length, CODE_LENGTH - 1);
  return (
    <div className="group relative w-full max-w-[320px]">
      <input
        value={value}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH);
          if (digits === value) return;
          onChange(digits);
          if (digits.length === CODE_LENGTH) onComplete(digits);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault(); // it may sit in another form
          if (value.length === CODE_LENGTH) onComplete(value);
        }}
        onSelect={(e) => {
          // The boxes show no caret: keep it after the last digit.
          const field = e.currentTarget;
          const end = field.value.length;
          if (field.selectionStart === field.selectionEnd && field.selectionStart !== end) {
            field.setSelectionRange(end, end);
          }
        }}
        readOnly={disabled}
        inputMode="numeric"
        autoComplete="one-time-code"
        aria-label={label}
        aria-invalid={invalid}
        className="absolute inset-0 z-10 h-full w-full cursor-text bg-transparent text-center text-[16px] text-transparent caret-transparent selection:bg-transparent"
        style={{ outline: "none" }} // the current box shows the focus
        autoFocus
      />
      <div aria-hidden="true" className="grid grid-cols-6 gap-2">
        {Array.from({ length: CODE_LENGTH }, (_, i) => (
          <span
            key={i}
            className={`flex h-[52px] items-center justify-center rounded-[11px] border bg-surface text-[22px] font-bold tabular-nums text-ink transition-colors duration-150 ${
              invalid
                ? "border-danger"
                : i === next && !disabled
                  ? "border-strong group-focus-within:border-2 group-focus-within:border-accentink"
                  : "border-strong"
            } ${disabled ? "opacity-60" : ""}`}
          >
            {value[i] ?? ""}
          </span>
        ))}
      </div>
    </div>
  );
}

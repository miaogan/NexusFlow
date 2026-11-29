import { useEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

type Variant = "primary" | "ghost" | "danger" | "subtle";

const variantClasses: Record<Variant, string> = {
  primary:
    "bg-accent text-ink-950 hover:bg-accent/90 disabled:opacity-50 font-medium",
  ghost:
    "border border-white/10 text-slate-200 hover:border-accent/40 hover:text-accent disabled:opacity-50",
  danger:
    "border border-rose-500/40 text-rose-300 hover:bg-rose-500/10 disabled:opacity-50",
  subtle:
    "bg-white/5 text-slate-300 hover:bg-white/10 disabled:opacity-50",
};

export function Button({
  variant = "primary",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-xs transition focus:outline-none focus:ring-2 focus:ring-accent/40 ${variantClasses[variant]} ${className}`}
      {...props}
    />
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/**
 * Custom select: the trigger matches the console inputs, and the option list is
 * rendered in a portal so it is never clipped by scroll containers.
 */
export function Select({
  value,
  options,
  onChange,
  placeholder = "请选择",
  disabled = false,
  title,
  className = "",
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; bottom: number; width: number } | null>(
    null,
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((option) => option.value === value);
  const label = selected?.label ?? (value || placeholder);

  const openMenu = () => {
    const el = triggerRef.current;
    if (!el || disabled) return;
    const box = el.getBoundingClientRect();
    const width = Math.min(Math.max(box.width, 180), window.innerWidth - 16);
    setRect({
      left: Math.min(box.left, window.innerWidth - width - 8),
      top: box.bottom + 6,
      bottom: window.innerHeight - box.top + 6,
      width,
    });
    const index = options.findIndex((option) => option.value === value);
    setActive(index >= 0 ? index : 0);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    const onScroll = (event: Event) => {
      // Scrolling the option list itself must not dismiss it.
      if (menuRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("resize", close);
    // Capture scroll events from any scroll container.
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menuRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const choose = (option: SelectOption) => {
    if (option.disabled) return;
    onChange(option.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const move = (step: number) => {
    if (options.length === 0) return;
    let next = active;
    for (let i = 0; i < options.length; i += 1) {
      next = (next + step + options.length) % options.length;
      if (!options[next].disabled) break;
    }
    setActive(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = options[active];
      if (option) choose(option);
    }
  };

  const menu =
    open && rect
      ? createPortal(
          <div
            ref={menuRef}
            role="listbox"
            tabIndex={-1}
            style={{
              position: "fixed",
              left: rect.left,
              width: rect.width,
              zIndex: 1000,
              ...(rect.top + 280 > window.innerHeight
                ? { bottom: rect.bottom }
                : { top: rect.top }),
            }}
            className="max-h-64 overflow-y-auto rounded-xl border border-white/10 bg-ink-900/95 p-1 shadow-2xl shadow-black/60 backdrop-blur"
          >
            {options.length === 0 ? (
              <p className="px-2.5 py-2 text-[11px] text-slate-500">暂无可选项</p>
            ) : (
              options.map((option, index) => {
                const isSelected = option.value === value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-index={index}
                    disabled={option.disabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => choose(option)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[11px] transition ${
                      isSelected
                        ? "bg-accent/10 text-accent"
                        : index === active
                          ? "bg-white/5 text-slate-100"
                          : "text-slate-300"
                    } ${option.disabled ? "cursor-not-allowed opacity-50" : ""}`}
                  >
                    <span className="min-w-0 truncate">{option.label}</span>
                    {isSelected && (
                      <svg
                        className="h-3 w-3 shrink-0"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        title={title}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={onKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-ink-950 px-2.5 py-1.5 text-[11px] text-slate-200 outline-none transition hover:border-white/20 focus:border-accent/40 focus-visible:ring-2 focus-visible:ring-accent/20 disabled:cursor-not-allowed disabled:opacity-60 ${className}`}
      >
        <span className="min-w-0 truncate">{label}</span>
        <svg
          className={`h-3 w-3 shrink-0 text-slate-500 transition-transform ${open ? "rotate-180" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {menu}
    </>
  );
}

export function Card({
  title,
  action,
  children,
  className = "",
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      {(title || action) && (
        <header className="flex items-center justify-between border-b border-white/5 px-5 py-3">
          {title && <h3 className="panel-title">{title}</h3>}
          {action}
        </header>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function Spinner({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-accent ${className}`}
    />
  );
}

export function EmptyState({ icon, title, hint }: { icon?: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-center">
      {icon && <div className="mb-3 text-3xl opacity-40">{icon}</div>}
      <p className="text-sm font-medium text-slate-300">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

const stateColors: Record<string, string> = {
  PENDING: "bg-slate-500/15 text-slate-300",
  FETCHED: "bg-sky-500/15 text-sky-300",
  PARSING: "bg-amber-500/15 text-amber-300",
  PARSED: "bg-amber-500/15 text-amber-300",
  CHUNKED: "bg-violet-500/15 text-violet-300",
  EMBEDDED: "bg-violet-500/15 text-violet-300",
  INDEXED: "bg-emerald-500/15 text-emerald-300",
  REINDEXING: "bg-sky-500/15 text-sky-300",
  COMPLETED: "bg-emerald-500/15 text-emerald-300",
  FAILED: "bg-rose-500/15 text-rose-300",
};

export function StatePill({ state }: { state: string }) {
  const cls = stateColors[state] ?? "bg-white/5 text-slate-300";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium ${cls}`}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {state}
    </span>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-lg font-semibold text-slate-100">{title}</h1>
        {description && <p className="mt-1 text-xs text-slate-500">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function ProgressBar({ value }: { value: number }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/5">
      <div
        className="h-full rounded-full bg-gradient-to-r from-accent/60 to-accent transition-all"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function Pager({
  page,
  pageSize,
  total,
  loading = false,
  onChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  loading?: boolean;
  onChange: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
      <span>
        共 {total} 条 · 第 {page + 1} / {pages} 页
      </span>
      <div className="flex items-center gap-1.5">
        <Button
          variant="ghost"
          className="px-2 py-1 text-[10px]"
          disabled={loading || page <= 0}
          onClick={() => onChange(page - 1)}
        >
          上一页
        </Button>
        <Button
          variant="ghost"
          className="px-2 py-1 text-[10px]"
          disabled={loading || page + 1 >= pages}
          onClick={() => onChange(page + 1)}
        >
          下一页
        </Button>
      </div>
    </div>
  );
}

export function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400">
      {children}
    </span>
  );
}

export function IconTrash({ className = "" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      width="14"
      height="14"
    >
      <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    </svg>
  );
}

export function IconRefresh({ className = "" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      width="14"
      height="14"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />
    </svg>
  );
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

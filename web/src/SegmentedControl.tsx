import type { KeyboardEvent, ReactNode } from "react";

type Option<T extends string> = { id: T; label: string; content?: ReactNode };
type Props<T extends string> = {
  label: string;
  className?: string;
  options: readonly Option<T>[];
  value: T;
  onChange: (value: T) => void;
} & ({ kind: "radio" } | { kind: "tabs"; tabIds: (id: T) => { tab: string; panel: string } });

export function SegmentedControl<T extends string>(props: Props<T>) {
  const { label, className, options, value, onChange } = props;

  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % options.length;
        break;
      case "ArrowLeft":
        next = (index + options.length - 1) % options.length;
        break;
      case "ArrowDown":
        if (props.kind !== "radio") return;
        next = (index + 1) % options.length;
        break;
      case "ArrowUp":
        if (props.kind !== "radio") return;
        next = (index + options.length - 1) % options.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    const button = event.currentTarget.parentElement?.children[next] as HTMLButtonElement | undefined;
    button?.focus();
    onChange(options[next]!.id);
  };

  return (
    <div className={className ? `segmented-control ${className}` : "segmented-control"} role={props.kind === "tabs" ? "tablist" : "radiogroup"} aria-label={label}>
      {options.map((option, index) => {
        const selected = value === option.id;
        const ids = props.kind === "tabs" ? props.tabIds(option.id) : undefined;
        const semantics = ids
          ? { role: "tab", id: ids.tab, "aria-controls": ids.panel, "aria-selected": selected }
          : { role: "radio", "aria-checked": selected };
        return (
          <button key={option.id} type="button" {...semantics} aria-label={option.label} tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option.id)} onKeyDown={(event) => move(event, index)}>
            {option.content ?? option.label}
          </button>
        );
      })}
    </div>
  );
}

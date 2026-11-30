"use client";
// A select in the Enclaus look, instead of the browser's own dropdown (which cannot be styled).
// Follows the ARIA "select-only combobox" pattern: a button with role="combobox" and a listbox.
// Keyboard: Enter, Space, ArrowDown or ArrowUp open; arrows, Home and End move; Enter or Space
// picks; Escape or Tab closes; typing a letter jumps to the next option starting with it.
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./Icon";

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  /** Optional second line, shown in the list only. */
  description?: string;
}

export function Select<T extends string | number>({ id, value, options, onChange }: { id: string; value: T; options: SelectOption<T>[]; onChange: (value: T) => void }) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [up, setUp] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const selected = options[selectedIndex];

  // Close when clicking anywhere else.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  // Keep the active option in view while moving with the keyboard.
  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const show = (index = selectedIndex) => {
    // Open upward when there is not enough room below the trigger (list is at most 300 px tall).
    const rect = root.current?.getBoundingClientRect();
    if (rect) setUp(window.innerHeight - rect.bottom < 320 && rect.top > window.innerHeight - rect.bottom);
    setActive(index);
    setOpen(true);
  };
  const pick = (index: number) => {
    onChange(options[index].value);
    setOpen(false);
  };

  function onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    const last = options.length - 1;
    if (!open) {
      if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        show(event.key === "ArrowUp" ? Math.max(0, selectedIndex - 1) : selectedIndex);
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((index) => Math.min(last, index + 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        setActive((index) => Math.max(0, index - 1));
        return;
      case "Home":
        event.preventDefault();
        setActive(0);
        return;
      case "End":
        event.preventDefault();
        setActive(last);
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        pick(active);
        return;
      case "Escape":
        event.preventDefault();
        setOpen(false);
        return;
      case "Tab":
        setOpen(false);
        return;
      default:
        if (event.key.length === 1) {
          const letter = event.key.toLowerCase();
          const order = [...options.keys()].map((offset) => (active + 1 + offset) % options.length);
          const next = order.find((index) => options[index].label.toLowerCase().startsWith(letter));
          if (next !== undefined) setActive(next);
        }
    }
  }

  const optionId = (index: number) => `${listId}-option-${index}`;
  return (
    <div className="select" ref={root} data-open={open || undefined} data-up={up || undefined}>
      <button
        id={id}
        type="button"
        className="select__trigger"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open ? optionId(active) : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span>{selected?.label}</span>
      </button>
      <ul className="select__list" id={listId} role="listbox" ref={list} hidden={!open}>
        {options.map((option, index) => (
          <li
            key={String(option.value)}
            id={optionId(index)}
            role="option"
            aria-selected={index === selectedIndex}
            data-active={index === active || undefined}
            onPointerEnter={() => setActive(index)}
            onPointerDown={(event) => event.preventDefault()} // keep focus on the trigger
            onClick={() => pick(index)}
          >
            <span className="select__text">
              <b>{option.label}</b>
              {option.description ? <small>{option.description}</small> : null}
            </span>
            {index === selectedIndex ? <Icon name="check" size={16} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

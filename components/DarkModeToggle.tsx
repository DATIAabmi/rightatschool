"use client";

import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";

function readIsDark(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

export default function DarkModeToggle() {
  // Initialize from the DOM — the inline <head> script runs before React
  // hydrates, so the attribute is already correct when this reads it.
  const [isDark, setIsDark] = useState<boolean | null>(null);

  useEffect(() => {
    setIsDark(readIsDark());
  }, []);

  function toggle() {
    const next = !(isDark ?? false);
    setIsDark(next);
    if (next) {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    try {
      localStorage.setItem("theme", next ? "dark" : "light");
    } catch {}
  }

  const checked = isDark ?? false;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label="Dark mode"
      onClick={toggle}
      className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg text-[0.84rem] font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 transition-colors"
    >
      <span className="flex items-center gap-3">
        {checked ? (
          <Moon size={16} className="text-indigo-400" />
        ) : (
          <Sun size={16} className="text-gray-400" />
        )}
        Dark mode
      </span>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-4 w-7 shrink-0 rounded-full transition-colors ${
          checked ? "bg-indigo-500" : "bg-gray-300"
        }`}
      >
        <span
          className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-transform ${
            checked ? "translate-x-3.5" : "translate-x-0.5"
          }`}
        />
      </span>
    </button>
  );
}

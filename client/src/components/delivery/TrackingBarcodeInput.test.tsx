// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrackingBarcodeInput } from "./TrackingBarcodeInput";

vi.mock("@/lib/audioFeedback", () => ({ playAudioFeedback: vi.fn() }));

function Harness({
  onFormSubmit,
  onDialogKeyDown,
  onInputSubmit,
}: {
  onFormSubmit: () => void;
  onDialogKeyDown: (key: string) => void;
  onInputSubmit?: (val: string) => void;
}) {
  const [val, setVal] = useState("");
  return (
    <div role="dialog" onKeyDown={(e) => onDialogKeyDown(e.key)}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onFormSubmit();
        }}
      >
        <TrackingBarcodeInput
          id="tracking-test"
          value={val}
          onChange={setVal}
          onSubmit={onInputSubmit}
        />
        <output data-testid="val">{val}</output>
      </form>
    </div>
  );
}

describe("TrackingBarcodeInput", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).React = React;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("decodes physical HID barcode burst under Arabic keyboard layout and stops Enter from submitting modal forms", () => {
    const onFormSubmit = vi.fn();
    const onDialogKeyDown = vi.fn();
    act(() =>
      root.render(
        <Harness
          onFormSubmit={onFormSubmit}
          onDialogKeyDown={onDialogKeyDown}
        />,
      ),
    );

    const input = host.querySelector("input")!;
    // Simulate HID scanner burst sending BG-0468286 while Windows keyboard layout is Arabic 101
    const burst: Array<{ code: string; key: string; shiftKey?: boolean }> = [
      { code: "KeyB", key: "لآ", shiftKey: true },
      { code: "KeyG", key: "لأ", shiftKey: true },
      { code: "Minus", key: "-" },
      { code: "Digit0", key: "٠" },
      { code: "Digit4", key: "٤" },
      { code: "Digit6", key: "٦" },
      { code: "Digit8", key: "٨" },
      { code: "Digit2", key: "٢" },
      { code: "Digit8", key: "٨" },
      { code: "Digit6", key: "٦" },
    ];

    act(() => {
      for (const k of burst) {
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            code: k.code,
            key: k.key,
            shiftKey: Boolean(k.shiftKey),
          }),
        );
      }
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          code: "Enter",
          key: "Enter",
        }),
      );
    });

    expect(host.querySelector('[data-testid="val"]')?.textContent).toBe("BG-0468286");
    expect(onFormSubmit).not.toHaveBeenCalled();
    expect(onDialogKeyDown).not.toHaveBeenCalledWith("Enter");
  });

  it("canonicalizes pasted carrier QR URLs and Eastern Arabic digits immediately", () => {
    const onFormSubmit = vi.fn();
    const onDialogKeyDown = vi.fn();
    const onInputSubmit = vi.fn();
    act(() =>
      root.render(
        <Harness
          onFormSubmit={onFormSubmit}
          onDialogKeyDown={onDialogKeyDown}
          onInputSubmit={onInputSubmit}
        />,
      ),
    );

    const input = host.querySelector("input")!;
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      nativeInputValueSetter.call(input, "https://carrier.iq/track/٠٤٦٨٢٨٦");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(host.querySelector('[data-testid="val"]')?.textContent).toBe("0468286");

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Enter",
          code: "Enter",
        }),
      );
    });
    expect(onInputSubmit).toHaveBeenCalledWith("0468286");
    expect(onFormSubmit).not.toHaveBeenCalled();
  });

  it("handles 40ms/key wireless scanner bursts and pasted Arabic-101 ASCII-digit codes without swallowing Enter", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T12:00:00Z"));
    try {
      const onFormSubmit = vi.fn();
      const onDialogKeyDown = vi.fn();
      const onInputSubmit = vi.fn();
      act(() =>
        root.render(
          <Harness
            onFormSubmit={onFormSubmit}
            onDialogKeyDown={onDialogKeyDown}
            onInputSubmit={onInputSubmit}
          />,
        ),
      );

      const input = host.querySelector("input")!;
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;

      // Windows Arabic-101 emits Arabic letters for BG and standard ASCII digits for 0468286
      const wirelessBurst: Array<{ code: string; key: string; shiftKey?: boolean }> = [
        { code: "KeyB", key: "لآ", shiftKey: true },
        { code: "KeyG", key: "لأ", shiftKey: true },
        { code: "Minus", key: "-" },
        { code: "Digit0", key: "0" },
        { code: "Digit4", key: "4" },
        { code: "Digit6", key: "6" },
        { code: "Digit8", key: "8" },
        { code: "Digit2", key: "2" },
        { code: "Digit8", key: "8" },
        { code: "Digit6", key: "6" },
      ];

      act(() => {
        for (let idx = 0; idx < wirelessBurst.length; idx += 1) {
          const k = wirelessBurst[idx]!;
          const ev = new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            code: k.code,
            key: k.key,
            shiftKey: Boolean(k.shiftKey),
          });
          input.dispatchEvent(ev);
          if (!ev.defaultPrevented) {
            nativeInputValueSetter.call(input, input.value + k.key);
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          vi.advanceTimersByTime(40);
        }
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            code: "Enter",
            key: "Enter",
          }),
        );
      });

      expect(host.querySelector('[data-testid="val"]')?.textContent).toBe("BG-0468286");
      expect(onInputSubmit).toHaveBeenCalledTimes(1);
      expect(onInputSubmit).toHaveBeenCalledWith("BG-0468286");
      expect(onFormSubmit).not.toHaveBeenCalled();
      expect(onDialogKeyDown).not.toHaveBeenCalledWith("Enter");

      // Also verify direct paste of Arabic-101 layout output with ASCII digits canonicalizes immediately
      act(() => {
        nativeInputValueSetter.call(input, "لآلأ-0991122");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(host.querySelector('[data-testid="val"]')?.textContent).toBe("BG-0991122");
    } finally {
      vi.useRealTimers();
    }
  });
});

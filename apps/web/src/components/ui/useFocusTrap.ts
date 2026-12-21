'use client';

import { useEffect, useRef } from 'react';
import { focusableWithin, nextTrapIndex } from './focus';

/**
 * Keeps focus inside an open dialog and gives it back when the dialog closes.
 *
 * Open dialogs form a stack: only the topmost one handles Tab and Escape, so
 * two dialogs open at once (a confirm over a form) do not both close on one
 * keypress. The trigger is the element that had focus when the dialog opened;
 * on close it gets focus back, unless it has left the document.
 */
const trapStack: number[] = [];
let nextTrapId = 0;

export function useFocusTrap(open: boolean, onClose: () => void) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    const id = ++nextTrapId;
    trapStack.push(id);
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusables = () => (container ? focusableWithin(container) : []);
    const first = focusables()[0];
    // Move focus INTO the dialog. The container is the fallback so the dialog
    // itself is announced when it has nothing focusable inside it.
    if (first) first.focus();
    else container?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (trapStack[trapStack.length - 1] !== id) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      if (list.length === 0) {
        event.preventDefault();
        container?.focus();
        return;
      }
      const current = list.indexOf(document.activeElement as HTMLElement);
      const next = nextTrapIndex(current, list.length, event.shiftKey);
      if (next >= 0) {
        event.preventDefault();
        list[next]?.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const at = trapStack.indexOf(id);
      if (at >= 0) trapStack.splice(at, 1);
      if (trigger && trigger.isConnected) trigger.focus();
    };
  }, [open]);

  return containerRef;
}

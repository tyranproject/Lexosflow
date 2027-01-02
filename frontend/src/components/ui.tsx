import React, { useContext, useEffect, useRef } from 'react';
import { Ctx } from '../ctx';
import { X } from 'lucide-react';

/* Tumpukan modal terbuka: hanya modal teratas yang merespons Escape/Tab. */
const modalStack: symbol[] = [];

export function Modal(props: {
  title: string; onClose: () => void; children: React.ReactNode; wide?: boolean;
  /** Kaki modal tetap (di luar .modal-body yang scroll): tombol
   * Setuju/Tolak modal persetujuan selalu terlihat walau isi panjang
   * atau jendela pendek. */
  footer?: React.ReactNode;
}) {
  const app = useContext(Ctx);
  const L = app?.state.settings.language === 'en' ? { close: 'Close' } : { close: 'Tutup' };
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  useEffect(() => {
    const id = Symbol('modal');
    modalStack.push(id);
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    // Fokus awal: kontrol pertama yang bisa difokus, selain tombol tutup bila ada pilihan lain.
    const focusables = () => Array.from(
      dialog?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    const initial = focusables().find((el) => el.getAttribute('aria-label') !== 'Tutup' && el.getAttribute('aria-label') !== 'Close') ?? focusables()[0];
    (initial ?? dialog)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== id) return; // bukan modal teratas
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      } else if (e.key === 'Tab') {
        const items = focusables();
        if (!items.length) { e.preventDefault(); dialog?.focus(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const i = modalStack.indexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
      // Pulihkan fokus ke elemen sebelum modal dibuka.
      if (previouslyFocused && document.contains(previouslyFocused)) previouslyFocused.focus();
    };
  }, []);

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div ref={dialogRef} tabIndex={-1}
        className={`modal${props.wide ? ' modal-wide' : ''}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-label={props.title}>
        <div className="modal-head">
          <h3>{props.title}</h3>
          <button type="button" className="icon-btn" onClick={props.onClose} aria-label={L.close} title={L.close}><X size={16} /></button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer != null && props.footer !== false && (
          <div className="modal-foot">{props.footer}</div>
        )}
      </div>
    </div>
  );
}

export function Field(props: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span className="hint">{props.hint}</span>}
    </label>
  );
}

export function Badge(props: { children: React.ReactNode; tone?: 'warn' | 'ok' | 'danger' | 'info' }) {
  return <span className={`badge badge-${props.tone ?? 'info'}`}>{props.children}</span>;
}

export function Empty(props: { title: string; icon?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="empty">
      {props.icon && <p aria-hidden="true" style={{ margin: '0 0 8px' }}>{props.icon}</p>}
      <p className="empty-title">{props.title}</p>
      {props.children}
    </div>
  );
}

export function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={props.checked} aria-label={props.label}
      className={`toggle${props.checked ? ' on' : ''}`} onClick={() => props.onChange(!props.checked)}>
      <span className="toggle-knob" />
    </button>
  );
}

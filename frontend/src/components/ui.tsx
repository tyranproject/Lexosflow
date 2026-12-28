import React from 'react';
import { X } from 'lucide-react';

export function Modal(props: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className={`modal${props.wide ? ' modal-wide' : ''}`} onClick={(e) => e.stopPropagation()} role="dialog" aria-label={props.title}>
        <div className="modal-head">
          <h3>{props.title}</h3>
          <button className="icon-btn" onClick={props.onClose} aria-label="Tutup"><X size={16} /></button>
        </div>
        <div className="modal-body">{props.children}</div>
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

export function Empty(props: { title: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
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

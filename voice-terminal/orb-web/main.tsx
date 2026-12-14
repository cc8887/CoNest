import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DitherOrb } from './vendor/orbe/dither-orb/dither-orb';
import type { OrbState } from './vendor/lib/orb-state';

declare global {
  interface Window {
    setVoiceOrb: (state: OrbState, level: number, visible: boolean) => void;
  }
}

let frame = { state: 'idle' as OrbState, level: 0, visible: true };
let refresh = () => {};
window.setVoiceOrb = (state, level, visible) => {
  frame = { state, level, visible };
  refresh();
};

function Orb() {
  const [state, setState] = useState(frame.state);
  const [visible, setVisible] = useState(frame.visible);
  const [size, setSize] = useState(0);
  const levelRef = useRef(frame.level);
  useEffect(() => {
    const stage = document.getElementById('orb')!;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize(Math.floor(Math.min(width, height) * 0.80));
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    refresh = () => {
      levelRef.current = frame.level;
      setState(frame.state);
      setVisible(frame.visible);
    };
    refresh();
    return () => { refresh = () => {}; };
  }, []);
  return visible && size > 0 ? (
    <DitherOrb state={state} size={size} speed={0.8} levelRef={levelRef} label="Dither Orb" />
  ) : null;
}

createRoot(document.getElementById('orb')!).render(<Orb />);

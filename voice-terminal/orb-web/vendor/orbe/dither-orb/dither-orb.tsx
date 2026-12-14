'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Dithering } from '@paper-design/shaders-react';
import {
  blendEnergy,
  blendStates,
  clamp01,
  ERROR_COLOR_FROM,
  ERROR_COLOR_TO,
  hexToRgb,
  orbVars,
  type OrbProps,
  type OrbState,
} from '../../lib/orb-state';
import { mixHex, mixRgb, rgbToHex, shadeHex, tintHex, type Rgb } from '../../lib/orb-color';
import { useOrbAnimator, type OrbFrame } from '../../lib/use-orb-animator';
import { useReducedMotion } from '../../lib/use-reduced-motion';
import { useWebGLSupport } from '../../lib/use-webgl-support';

type ShaderUniforms = Record<string, number | number[]>;

interface PaperMount {
  setUniforms: (uniforms: ShaderUniforms) => void;
  setFrame: (frame: number) => void;
}

interface PaperHost {
  paperShaderMount?: PaperMount;
}

const GL_ATTRIBUTES: WebGLContextAttributes = {
  antialias: false,
  alpha: true,
  premultipliedAlpha: true,
  powerPreference: 'low-power',
};

const CANVAS_OVERDRAW = 1.18;
const TRANSPARENT = '#00000000';
const DOT_PX = 4;
const BASE_FRAME = 6000;
const STATIC_PHASE = 0.9;
const MAX_PIXEL_RATIO = 2;
const TAU = Math.PI * 2;

type DitherTune = {
  flow: number;
  shift: number;
  pulse: number;
  outer: number;
  inner: number;
  beat: number;
  beatRate: number;
  error: number;
  r1: number;
  g1: number;
  b1: number;
  r2: number;
  g2: number;
  b2: number;
};

const TUNE: Record<OrbState, DitherTune> = {
  idle: {
    flow: 0, shift: 0.28, pulse: 0.89, outer: 0, inner: 0, beat: 0, beatRate: 0, error: 0,
    r1: 45, g1: 212, b1: 191, r2: 74, g2: 222, b2: 128,
  },
  connecting: {
    flow: 0, shift: 0.38, pulse: 0.89, outer: 0, inner: 0, beat: 0, beatRate: 0, error: 0,
    r1: 245, g1: 158, b1: 11, r2: 253, g2: 224, b2: 71,
  },
  listening: {
    flow: 0.13, shift: 0.26, pulse: 0.9, outer: 0.30, inner: 0.08, beat: 0.03, beatRate: 0.10, error: 0,
    r1: 52, g1: 228, b1: 184, r2: 45, g2: 212, b2: 212,
  },
  thinking: {
    flow: 1.45, shift: 0.5, pulse: 0.9, outer: 0.24, inner: 0.32, beat: 1, beatRate: 0.72, error: 0,
    r1: 251, g1: 146, b1: 60, r2: 253, g2: 224, b2: 71,
  },
  speaking: {
    flow: 0.98, shift: 0.44, pulse: 0.92, outer: 0.36, inner: 0.92, beat: 0.16, beatRate: 0.36, error: 0,
    r1: 6, g1: 232, b1: 249, r2: 125, g2: 249, b2: 255,
  },
  error: {
    flow: 1.65, shift: 0.5, pulse: 0.94, outer: 0.24, inner: 0.24, beat: 0.5, beatRate: 0.55, error: 1,
    r1: 251, g1: 113, b1: 133, r2: 244, g2: 63, b2: 94,
  },
  disabled: {
    flow: 0.04, shift: 0.3, pulse: 0.86, outer: 0, inner: 0, beat: 0, beatRate: 0.2, error: 0,
    r1: 92, g1: 118, b1: 114, r2: 116, g2: 140, b2: 136,
  },
};

const toShaderColor = ([r, g, b]: Rgb): number[] => [r / 255, g / 255, b / 255, 1];

const tuneColors = (tune: DitherTune, shift: number) => {
  const from: Rgb = [tune.r1, tune.g1, tune.b1];
  const to: Rgb = [tune.r2, tune.g2, tune.b2];
  const errMixedFrom = mixRgb(from, hexToRgb(ERROR_COLOR_FROM), clamp01(tune.error));
  const errMixedTo = mixRgb(to, hexToRgb(ERROR_COLOR_TO), clamp01(tune.error));
  return { front: tintHex(rgbToHex(mixRgb(errMixedFrom, errMixedTo, clamp01(shift))), 0.04) };
};

export const DitherOrb = ({
  state = 'idle',
  size = 168,
  speed = 1,
  colorFrom = '#34f5c5',
  colorTo = '#22d3ee',
  levelRef,
  label = 'Assistant orb',
  className,
  ref,
}: OrbProps) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const sphereRef = useRef<HTMLDivElement>(null);
  const shaderRef = useRef<PaperHost | null>(null);
  const clockRef = useRef({ phase: 0, shader: 0, beat: 0 });
  const reduced = useReducedMotion();
  const webgl = useWebGLSupport();
  const showShader = webgl === true;
  const [seed] = useState(() => {
    const tune = TUNE[state];
    return { ...tune, ...tuneColors(tune, tune.shift) };
  });

  const setRootRef = (node: HTMLDivElement | null) => {
    rootRef.current = node;
    if (typeof ref === 'function') {
      ref(node);
    } else if (ref) {
      ref.current = node;
    }
  };

  const bindShader = useCallback((node: PaperHost | null) => {
    shaderRef.current = node;
  }, []);

  const onFrame = (frame: OrbFrame) => {
    const root = rootRef.current;
    if (!root) return;
    const clock = clockRef.current;
    const step = Math.max(0, frame.phase - clock.phase);
    clock.phase = frame.phase;
    const tune = blendStates(frame.weights, TUNE);
    const level = frame.reduced ? blendEnergy(frame.weights, STATIC_PHASE) : frame.level;
    clock.beat += step * tune.beatRate;
    const wave = frame.reduced ? 0.5 : 0.5 - 0.5 * Math.cos(clock.beat * TAU);
    const inner = level * tune.inner + wave * tune.beat * 0.4;
    const outer = level * tune.outer + wave * tune.beat * 0.3;
    clock.shader += step * (tune.flow + inner * 0.9);
    // Keep the expanded sphere within the terminal's display area at high audio levels.
    const pulse = Math.min(0.94, tune.pulse + outer * 0.085);
    root.style.setProperty('--orb-level', level.toFixed(4));
    root.style.setProperty('--orb-outer', clamp01(outer).toFixed(4));
    const mount = shaderRef.current?.paperShaderMount;
    if (!mount) return;
    const { front } = tuneColors(tune, tune.shift + inner * 0.48);
    Reflect.set(mount, 'currentFrame', BASE_FRAME + clock.shader * 1000);
    mount.setUniforms({
      u_colorFront: toShaderColor(hexToRgb(front)),
      u_scale: pulse / CANVAS_OVERDRAW,
    });
  };

  useOrbAnimator(rootRef, { state, levelRef, speed, onFrame });

  useEffect(() => {
    if (state !== 'error' || reduced) return;
    const el = sphereRef.current;
    if (!el) return;
    const shake = el.animate(
      [
        { transform: 'translateX(0)' },
        { transform: 'translateX(-1.5px)' },
        { transform: 'translateX(3px)' },
        { transform: 'translateX(-2px)' },
        { transform: 'translateX(1px)' },
        { transform: 'translateX(0)' },
      ],
      { duration: 340, easing: 'ease-out' },
    );
    return () => shake.cancel();
  }, [state, reduced]);

  const canvasSize = Math.round(size * CANVAS_OVERDRAW);
  const canvasOffset = Math.round((size - canvasSize) / 2);
  const fallbackLayers = [
    { key: 'brand', from: colorFrom, to: colorTo, visible: state !== 'error' },
    { key: 'error', from: ERROR_COLOR_FROM, to: ERROR_COLOR_TO, visible: state === 'error' },
  ].map(({ key, from: f, to: t, visible }) => ({
    key,
    visible,
    body: `radial-gradient(circle, ${shadeHex(mixHex(f, t, 0.5), 0.3)} 1.5px, transparent 2.1px)`,
    glint: `radial-gradient(circle, ${tintHex(t, 0.2)} 1px, transparent 1.6px)`,
  }));

  return (
    <div
      ref={setRootRef}
      role="img"
      aria-label={label}
      data-state={state}
      className={className}
      style={{
        ...orbVars({ size, speed, colorFrom, colorTo }),
        width: size,
        height: size,
        position: 'relative',
        opacity: state === 'disabled' ? 0.5 : 1,
        filter: state === 'disabled' ? 'grayscale(0.85)' : 'grayscale(0)',
        scale: showShader ? undefined : 'calc(1 + var(--orb-outer, 0) * 0.08)',
        transition: 'opacity 0.6s ease-out, filter 0.6s ease-out',
      }}
    >
      <div
        ref={sphereRef}
        style={{
          position: 'absolute',
          inset: 0,
        }}
      >
        {showShader ? (
          <div
            style={{
              position: 'absolute',
              top: canvasOffset,
              left: canvasOffset,
              width: canvasSize,
              height: canvasSize,
            }}
          >
            <Dithering
              ref={bindShader}
              width={canvasSize}
              height={canvasSize}
              colorBack={TRANSPARENT}
              colorFront={seed.front}
              shape="sphere"
              type="4x4"
              size={DOT_PX}
              scale={seed.pulse / CANVAS_OVERDRAW}
              speed={0}
              frame={BASE_FRAME}
              fit="cover"
              minPixelRatio={1}
              maxPixelCount={canvasSize * canvasSize * MAX_PIXEL_RATIO * MAX_PIXEL_RATIO}
              webGlContextAttributes={GL_ATTRIBUTES}
            />
          </div>
        ) : (
          <div aria-hidden style={{ position: 'absolute', inset: 0 }}>
            {fallbackLayers.map((layer) => (
              <div
                key={layer.key}
                style={{
                  position: 'absolute',
                  inset: 0,
                  opacity: layer.visible ? 1 : 0,
                  transition: 'opacity 0.35s ease',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    backgroundImage: layer.body,
                    backgroundSize: '5px 5px',
                    maskImage:
                      'radial-gradient(circle at 50% 50%, black 42%, rgba(0,0,0,0.55) 58%, rgba(0,0,0,0.18) 68%, transparent 76%)',
                  }}
                />
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    backgroundImage: layer.glint,
                    backgroundSize: '6px 6px',
                    maskImage:
                      'radial-gradient(circle at 36% 30%, black 12%, rgba(0,0,0,0.4) 32%, transparent 55%)',
                    opacity: 'calc(0.35 + var(--orb-level, 0) * 0.65)',
                  }}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

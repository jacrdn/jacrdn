"use client";
import { useSyncExternalStore } from "react";
import { getStudio, type Studio } from "../store";

export function useStudio(): Studio {
  const s = getStudio();
  useSyncExternalStore(s.subscribe, s.getVersion, () => 0);
  return s;
}

/** DPR-aware canvas sizing; returns the device pixel ratio used. */
export function sizeCanvas(c: HTMLCanvasElement, w: number, h: number): number {
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(w * dpr));
  const H = Math.max(1, Math.round(h * dpr));
  if (c.width !== W || c.height !== H) {
    c.width = W;
    c.height = H;
  }
  return dpr;
}

let checker: HTMLCanvasElement | null = null;
/** 16 px light checkerboard tile for transparent areas. */
export function checkerTile(): HTMLCanvasElement {
  if (checker) return checker;
  const c = document.createElement("canvas");
  c.width = c.height = 16;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 16, 16);
  ctx.fillStyle = "#e4e4e0";
  ctx.fillRect(0, 0, 8, 8);
  ctx.fillRect(8, 8, 8, 8);
  checker = c;
  return c;
}

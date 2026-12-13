import type { DriftSummaryPayload } from '../types/drift';

const DATA_BASE_URL = (import.meta.env.VITE_DATA_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

export const fetchDriftSummary = async (): Promise<DriftSummaryPayload> => {
  const res = await fetch(`${DATA_BASE_URL}/drift_summary.json`);
  if (!res.ok) {
    throw new Error('Failed to load model drift and calibration summary');
  }
  return res.json() as Promise<DriftSummaryPayload>;
};


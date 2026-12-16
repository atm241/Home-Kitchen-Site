import React from 'react';
import { StorageLocation } from '../../types';
import styles from './StorageBadge.module.css';

export const STORAGE_LABEL: Record<StorageLocation, string> = {
  fridge: 'Fridge',
  freezer: 'Freezer',
  pantry: 'Pantry',
};

/** Small pill saying where something is kept. */
const StorageBadge: React.FC<{ location: StorageLocation }> = ({ location }) => (
  <span className={`${styles.badge} ${styles[location]}`}>{STORAGE_LABEL[location]}</span>
);

export default StorageBadge;

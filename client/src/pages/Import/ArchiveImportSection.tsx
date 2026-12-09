import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  ArchiveFormat,
  ArchiveImportResult,
  errorMessage,
  recipesApi,
} from '../../services/api';
import Icon from '../../components/Icon/Icon';
import styles from './ArchiveImportSection.module.css';

export const MAX_ARCHIVE_BYTES = 15 * 1024 * 1024; // 15 MB binary

const FORMAT_LABELS: Record<ArchiveImportResult['format'], string> = {
  paprika: 'Paprika',
  mealie: 'Mealie',
  tandoor: 'Tandoor',
};

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Could not read file contents.'));
        return;
      }
      const commaIndex = reader.result.indexOf(',');
      resolve(commaIndex >= 0 ? reader.result.slice(commaIndex + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ArchiveImportSection: React.FC = () => {
  const { hash } = useLocation();
  const sectionRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [format, setFormat] = useState<ArchiveFormat>('auto');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ArchiveImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (hash === '#migrate' && typeof sectionRef.current?.scrollIntoView === 'function') {
      sectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [hash]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setResult(null);

    if (!file) {
      setSelectedFile(null);
      setError(null);
      return;
    }

    if (file.size > MAX_ARCHIVE_BYTES) {
      setSelectedFile(null);
      setError('This file is larger than 15 MB. Please export a smaller batch and try again.');
      return;
    }

    setError(null);
    setSelectedFile(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || importing) return;

    if (selectedFile.size > MAX_ARCHIVE_BYTES) {
      setError('This file is larger than 15 MB. Please export a smaller batch and try again.');
      return;
    }

    setImporting(true);
    setError(null);
    setResult(null);

    let dataBase64: string;
    try {
      dataBase64 = await readFileAsBase64(selectedFile);
    } catch (readErr) {
      setError(readErr instanceof Error ? readErr.message : 'Could not read the selected file.');
      setImporting(false);
      return;
    }

    try {
      const { data } = await recipesApi.importArchive({
        format,
        filename: selectedFile.name,
        data_base64: dataBase64,
      });
      setResult(data);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    } catch (err) {
      setError(errorMessage(err, 'Cookbook import failed. Please check the file and try again.'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <section id="migrate" ref={sectionRef} className={styles.section} aria-labelledby="migrate-heading">
      <div className={styles.header}>
        <span className={styles.headerIcon}>
          <Icon name="upload" size={20} />
        </span>
        <div>
          <h2 id="migrate-heading" className={styles.heading}>Migrate from another app</h2>
          <p className={styles.subtitle}>
            Import your cookbook from Paprika, Mealie, or Tandoor in one step.
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit} className={styles.form}>
        <div className={styles.field}>
          <label htmlFor="archive-format" className={styles.label}>Format</label>
          <select
            id="archive-format"
            value={format}
            onChange={(e) => setFormat(e.target.value as ArchiveFormat)}
            disabled={importing}
            className={styles.select}
          >
            <option value="auto">Auto-detect</option>
            <option value="paprika">Paprika (.paprikarecipes)</option>
            <option value="mealie">Mealie (.zip / .json)</option>
            <option value="tandoor">Tandoor (.zip / .json)</option>
          </select>
        </div>

        <div className={styles.field}>
          <label htmlFor="archive-file" className={styles.label}>Export file</label>
          <input
            ref={fileInputRef}
            id="archive-file"
            type="file"
            accept=".paprikarecipes,.paprikarecipe,.zip,.json"
            onChange={handleFileChange}
            disabled={importing}
            className={styles.fileInput}
          />
          <p className={styles.hint}>
            {selectedFile
              ? `${selectedFile.name} (${formatFileSize(selectedFile.size)})`
              : 'Up to 15 MB · .paprikarecipes, .paprikarecipe, .zip, or .json'}
          </p>
        </div>

        <div className={styles.actions}>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={importing || !selectedFile}
          >
            {importing && <span className={styles.spinner} aria-hidden="true" />}
            {importing ? 'Importing cookbook...' : 'Import cookbook'}
          </button>
        </div>

        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}

        {result && (
          <div className={styles.result} role="status" aria-live="polite">
            <div className={styles.resultHeader}>
              <p className={styles.summary}>
                Imported {result.imported} · Skipped {result.skipped}{' '}
                {result.skipped === 1 ? 'duplicate' : 'duplicates'} · {result.failed} failed
              </p>
              <span className={styles.formatBadge}>{FORMAT_LABELS[result.format]}</span>
            </div>

            {result.recipes.length > 0 && (
              <ul className={styles.recipeList}>
                {result.recipes.map((recipe, idx) => (
                  <li key={`${recipe.status}-${recipe.id ?? idx}-${recipe.name}`} className={styles.recipeRow}>
                    <div className={styles.recipeInfo}>
                      {recipe.status === 'imported' && recipe.id != null ? (
                        <Link to={`/recipes/${recipe.id}`} className={styles.recipeLink}>
                          {recipe.name}
                        </Link>
                      ) : (
                        <span className={styles.recipeName}>{recipe.name}</span>
                      )}
                      {recipe.status === 'failed' && recipe.error && (
                        <span className={styles.failedError}>{recipe.error}</span>
                      )}
                    </div>

                    {recipe.status === 'imported' && (
                      <span className={styles.badgeImported}>Imported</span>
                    )}
                    {recipe.status === 'skipped' && (
                      <span className={styles.badgeSkipped}>Skipped duplicate</span>
                    )}
                    {recipe.status === 'failed' && (
                      <span className={styles.badgeFailed}>Failed</span>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {result.imported > 0 && (
              <Link to="/" className={styles.cookbookLink}>
                Go to your cookbook
              </Link>
            )}
          </div>
        )}
      </form>
    </section>
  );
};

export default ArchiveImportSection;

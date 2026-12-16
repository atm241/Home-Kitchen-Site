import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { recipesApi, recommendationsApi, RecipeRecommendation } from '../../services/api';
import Icon from '../../components/Icon/Icon';
import styles from './Pantry.module.css';

// Recommendation cards shown before "Show all" — keeps the pantry itself easy
// to reach now that the recommender surfaces the whole saved-recipe library.
const VISIBLE_RECOMMENDATIONS = 4;

interface Props {
  notify: (type: 'success' | 'error', message: string) => void;
}

/** "Cook from your pantry": recipes ranked by how much of them the pantry already covers. */
const PantryRecommendations: React.FC<Props> = ({ notify }) => {
  const [recommendations, setRecommendations] = useState<RecipeRecommendation[]>([]);
  // Starts loading, so the empty message doesn't flash before the first fetch.
  const [loading, setLoading] = useState(true);
  const [showAll, setShowAll] = useState(false);

  const load = async (forceRefresh: boolean) => {
    try {
      setLoading(true);
      const response = await recommendationsApi.get(forceRefresh);
      setRecommendations(response.data);
    } catch (error) {
      console.error('Error loading recommendations:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load(false);
  }, []);

  const handleRefresh = async () => {
    await load(true);
    notify('success', 'Recommendations refreshed!');
  };

  const handleAddRecipe = async (recipeId: number) => {
    try {
      await recipesApi.importFromSpoonacular(recipeId);
      notify('success', 'Recipe added successfully!');
    } catch (error) {
      console.error('Error adding recipe:', error);
      notify('error', 'Failed to add recipe');
    }
  };

  const visible = showAll ? recommendations : recommendations.slice(0, VISIBLE_RECOMMENDATIONS);

  return (
    <section className={styles.ideas}>
      <div className={styles.ideasHeader}>
        <div>
          <h2>Cook from your pantry</h2>
          <p className={styles.subtitle}>Recipes that use what you already have</p>
        </div>
        <div className={styles.ideasActions}>
          <Link to="/?filter=pantry" className="btn btn-ghost">See all in cookbook</Link>
          <button
            onClick={handleRefresh}
            className={styles.iconAction}
            disabled={loading}
            aria-label="Refresh recipe ideas"
          >
            <Icon name="refresh" size={16} />
          </button>
        </div>
      </div>
      {loading ? (
        <p className={styles.subtitle}>Finding recipes…</p>
      ) : recommendations.length === 0 ? (
        <p className={styles.subtitle}>No matches yet. Add more of what you have, or save more recipes.</p>
      ) : (
        <div className={styles.ideasGrid}>
          {visible.map((recipe) => {
            const saved = recipe.source === 'saved';
            return (
              <div key={`${recipe.source ?? 'spoonacular'}-${recipe.id}`} className={styles.ideaCard}>
                {saved ? (
                  <Link to={`/recipes/${recipe.id}`} className={styles.ideaName}>{recipe.name}</Link>
                ) : (
                  <a href={recipe.sourceUrl} target="_blank" rel="noopener noreferrer" className={styles.ideaName}>{recipe.name}</a>
                )}
                <div className={styles.ideaMatch}>
                  <div className={styles.matchBar}>
                    <div className={styles.matchBarFill} style={{ width: `${recipe.matchPercentage}%` }} />
                  </div>
                  <span>{recipe.matchPercentage}%</span>
                </div>
                <p className={styles.ideaMissing}>
                  {recipe.missingIngredients.length === 0
                    ? 'You have everything'
                    : `Need: ${recipe.missingIngredients.join(', ')}`}
                </p>
                {!saved && (
                  <button onClick={() => handleAddRecipe(recipe.id)} className={styles.ideaSave}>
                    <Icon name="plus" size={14} strokeWidth={2.5} /> Save to cookbook
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!loading && recommendations.length > VISIBLE_RECOMMENDATIONS && (
        <button onClick={() => setShowAll((prev) => !prev)} className={`btn btn-ghost ${styles.showMore}`}>
          {showAll ? 'Show fewer' : `Show all ${recommendations.length}`}
        </button>
      )}
    </section>
  );
};

export default PantryRecommendations;

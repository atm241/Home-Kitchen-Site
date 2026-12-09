import React from 'react';
import { Link } from 'react-router-dom';
import { UseItUpResult } from '../../services/api';
import Icon from '../../components/Icon/Icon';
import styles from './Pantry.module.css';

const daysLabel = (days: number) => (days < 0 ? 'expired' : days === 0 ? 'today' : `${days}d`);

/** "Use soon" strip: what's about to go off, and recipes that would use it. Renders nothing if nothing is. */
const UseItUpSection: React.FC<{ useItUp: UseItUpResult | null }> = ({ useItUp }) => {
  if (!useItUp || useItUp.expiringItems.length === 0) return null;

  return (
    <section className={styles.alertStrip}>
      <div className={styles.alertHead}>
        <Icon name="clock" size={18} />
        <strong>Use soon</strong>
      </div>
      <div className={styles.alertChips}>
        {useItUp.expiringItems.map((item) => (
          <span
            key={item.id}
            className={`${styles.expiringChip} ${item.days_until_expiry < 0 ? styles.expiringChipExpired : item.days_until_expiry <= 2 ? styles.expiringChipUrgent : ''}`}
          >
            {item.ingredient_name}
            <span className={styles.expiringChipDays}>{daysLabel(item.days_until_expiry)}</span>
          </span>
        ))}
      </div>
      {useItUp.recipes.length > 0 && (
        <div className={styles.alertRecipes}>
          <span className={styles.alertRecipesLabel}>Cook:</span>
          {useItUp.recipes.slice(0, 3).map((recipe) => (
            <Link key={recipe.id} to={`/recipes/${recipe.id}`} className={styles.alertRecipeLink}>
              {recipe.name}
            </Link>
          ))}
        </div>
      )}
    </section>
  );
};

export default UseItUpSection;

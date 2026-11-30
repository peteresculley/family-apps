import { stepSegments } from '../../../server/src/recipeText';
import { imageUrl, type Ingredient, type Recipe } from './api';

/** The recipe's picture, or a coloured tile with its first letter when it has none. */
export function Picture({ recipe, thumb = false, className }: { recipe: Recipe; thumb?: boolean; className?: string }) {
  if (recipe.image) return <img className={className} src={imageUrl(recipe.image, thumb)} alt="" loading="lazy" decoding="async" />;
  let h = 0;
  for (const c of recipe.title) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <div className={`${className ?? ''} no-picture`} style={{ background: `linear-gradient(135deg, hsl(${h} 55% 62%), hsl(${(h + 40) % 360} 60% 48%))` }}>
      <span>{recipe.title.trim().charAt(0).toUpperCase()}</span>
    </div>
  );
}

/** A step with its ingredients' amounts filled in at `ratio`, the amounts in bold. */
export function StepText({ text, ingredients, ratio }: { text: string; ingredients: Ingredient[]; ratio: number }) {
  return (
    <>
      {stepSegments(text, ingredients, ratio).map((s, i) =>
        'text' in s ? (
          <span key={i}>{s.text}</span>
        ) : (
          <span key={i} className="ing">
            {s.amount && <strong>{s.amount}</strong>} {s.name}
          </span>
        ),
      )}
    </>
  );
}

/** "Prep 15 min · Cook 1 h 10 min" */
export function timeText(r: Pick<Recipe, 'prepMin' | 'cookMin'>, short = false): string {
  const t = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`);
  if (short) {
    const total = (r.prepMin ?? 0) + (r.cookMin ?? 0);
    return total ? t(total) : '';
  }
  return [r.prepMin ? `Prep ${t(r.prepMin)}` : '', r.cookMin ? `Cook ${t(r.cookMin)}` : ''].filter(Boolean).join(' · ');
}

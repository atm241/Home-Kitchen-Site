-- Dried legumes keep for a year or more, but "black beans" categorized as
-- Proteins was inheriting raw meat's 3-day default (and Grains & Pasta's 180).
-- The meal planner also uses shelf life to decide what is a long-life staple
-- bought once per plan rather than every week, so this matters for budgets.

INSERT INTO shelf_life (keyword, category, days)
SELECT keyword, category, 365
FROM (VALUES ('black beans'), ('pinto beans'), ('kidney beans'), ('navy beans'), ('dried beans'),
             ('lentils'), ('red lentils'), ('chickpeas'), ('split peas')) AS k(keyword)
CROSS JOIN (VALUES ('Proteins'), ('Grains & Pasta'), ('Canned Goods')) AS c(category)
ON CONFLICT (keyword, category) DO UPDATE SET days = EXCLUDED.days;

-- Tortillas otherwise inherit Grains & Pasta's 180 days, which would make the
-- planner treat them as a long-life staple bought once a month.
INSERT INTO shelf_life (keyword, category, days) VALUES
('tortillas', 'Grains & Pasta', 14),
('tortillas', 'Baking', 14)
ON CONFLICT (keyword, category) DO UPDATE SET days = EXCLUDED.days;

// Only trusted, imported fixture functions can supply sandbox source.
export function fixtureSource(recipe) {
  const source = recipe.toString();
  return source.slice(source.indexOf("{") + 1, source.lastIndexOf("}")).split("\n").map((line) => line.startsWith("    ") ? line.slice(4) : line).join("\n").trim();
}

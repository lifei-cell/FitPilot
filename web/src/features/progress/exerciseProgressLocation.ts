export const progressPath = "/progress";

export function exerciseProgressHref(exerciseId: number) {
  return `${progressPath}?exercise=${exerciseId}`;
}

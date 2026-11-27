import { navigate } from "../../components/AppShell";

export function WorkoutReviewLink({ workoutId }: { workoutId: number }) {
  const href = `/coach?workout=${workoutId}`;
  return (
    <a className="secondary-button" href={href} onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(href);
    }}>让 AI 教练复盘</a>
  );
}

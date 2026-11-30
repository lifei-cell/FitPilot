import { AppLink } from "../../components/AppShell";

export function WorkoutReviewLink({ workoutId }: { workoutId: number }) {
  return <AppLink className="secondary-button" href={`/coach?workout=${workoutId}`}>让 AI 教练复盘</AppLink>;
}

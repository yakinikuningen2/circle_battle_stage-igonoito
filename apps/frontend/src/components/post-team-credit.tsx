import type { PostTeam } from "@logeek/shared";

export function PostTeamCredit({
  team,
  heading: Heading,
}: {
  team: PostTeam;
  heading: "h2" | "h4";
}) {
  return (
    <section className="grid min-w-0 gap-1 break-words [overflow-wrap:anywhere]">
      <Heading className="font-semibold">制作チーム</Heading>
      <p>{team.name}</p>
      {team.members.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="メンバー">
          {team.members.map((member) => (
            <li className="tag-chip max-w-full" key={member}>
              {member}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

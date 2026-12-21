// Use a narrow set of routine tasks. Short prompts can still require reasoning.
const routine = /^(?:please\s+)?(?:hi|hello|hey|translate|summari[sz]e|rewrite|rephrase|proofread|correct the grammar|define|what is|who is)\b/i;
const complex = /```|\b(?:debug|code|sql|implement|design|prove|solve|derive|analy[sz]e|compare|evaluate|explain why|trade[- ]?offs?|step[- ]by[- ]step|and then)\b/i;

export function selectRoutes(routes, prompt, limit, model) {
  if (model !== undefined)
    return {
      selected: routes.filter((route) => route.model === model),
      reason: 'Your choice',
    };
  if (routes.length === 1)
    return { selected: routes, reason: 'Only configured model' };

  const task = prompt.trim();
  const simple =
    task.length <= 1200 &&
    limit <= 512 &&
    routine.test(task) &&
    !complex.test(task);
  const tier = simple ? 'economy' : 'capable';
  const first = routes.find((route) => route.tier === tier) ?? routes[0];
  return {
    selected: [first, ...routes.filter((route) => route !== first)],
    reason: simple ? 'Auto · Routine task' : 'Auto · Complex or unclear task',
  };
}

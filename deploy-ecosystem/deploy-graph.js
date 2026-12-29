// Runs deploy(repo) on every repository of the graph once its upstream ones are deployed.
// A failure stops the downstream repositories only, and is reported once everything else is
// finished: the merge request queue must not go on while some repositories are still deploying
export default async function deploy_graph(graph, deploy) {
  const deploys = {};
  const errors = [];
  for (const [repo, upstreams] of Object.entries(graph)) {
    deploys[repo] = Promise.all(upstreams.map((upstream) => deploys[upstream])).then((results) => {
      if (results.includes(false)) {
        console.log(`Skip ${repo}: an upstream repository is not deployed`);
        return false;
      }
      return deploy(repo).then(
        () => true,
        (error) => {
          console.log(`${repo}: ${error.message}`);
          errors.push(error.message);
          return false;
        },
      );
    });
  }
  await Promise.all(Object.values(deploys));
  if (errors.length != 0) {
    throw new Error(errors.join("\n"));
  }
}

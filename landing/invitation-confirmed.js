(() => {
  let confirmation;
  try {
    confirmation = JSON.parse(sessionStorage.getItem("team-connect.invitation-confirmation"));
  } catch {
    return;
  }
  if (typeof confirmation?.email !== "string" || typeof confirmation.workspaceName !== "string") return;

  const workspace = confirmation.ownerName
    ? `${confirmation.workspaceName}, the workspace created by ${confirmation.ownerName}`
    : confirmation.workspaceName;
  document.querySelector("#confirmation-title").textContent = "Congratulations, your email is confirmed!";
  document.querySelector("#confirmation-details").textContent =
    `Use ${confirmation.email} and the password you set to sign in to ${workspace}.`;
})();

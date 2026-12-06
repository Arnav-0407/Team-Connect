const form = document.querySelector(".access-form");
const email = form.elements.email;
const submit = form.querySelector("button");
const formError = document.querySelector("#form-error");
const formSuccess = document.querySelector("#form-success");

window.dataLayer = window.dataLayer || [];

function clearFormError() {
  email.removeAttribute("aria-invalid");
  email.setAttribute("aria-describedby", "form-note");
  formError.hidden = true;
}

function showFormError(message, fieldError) {
  formError.hidden = false;
  formError.textContent = message;
  if (fieldError) {
    email.setAttribute("aria-invalid", "true");
    email.setAttribute("aria-describedby", "form-note form-error");
    email.focus();
  }
}

email.addEventListener("input", clearFormError);
form.noValidate = true;
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  clearFormError();
  formSuccess.hidden = true;
  email.value = email.value.trim();
  if (!email.validity.valid) {
    showFormError("Enter a valid work email address.", true);
    return;
  }

  const source = form.elements.source.value;
  const payload = { email: email.value, source };
  submit.disabled = true;
  submit.textContent = "Sending…";
  try {
    const response = await fetch(form.action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json();
    if (!response.ok) {
      showFormError(result.message, response.status === 400);
      return;
    }
    form.reset();
    formSuccess.hidden = false;
    formSuccess.textContent = result.message;
    window.dataLayer.push({ event: "access_request_submitted", source });
  } catch {
    showFormError("We couldn’t send your request. Check your connection and try again.", false);
  } finally {
    submit.disabled = false;
    submit.textContent = "Request access";
  }
});

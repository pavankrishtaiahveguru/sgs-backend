function success(response, message, data = {}, status = 200) {
  return response.status(status).json({ success: true, message, data });
}

function failure(response, message, status = 400, errors = []) {
  return response.status(status).json({ success: false, message, errors });
}

module.exports = { success, failure };

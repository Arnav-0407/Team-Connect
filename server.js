const express = require("express");
const { createVercelApp } = require("./server/vercel-app.cjs");

module.exports = createVercelApp(express());

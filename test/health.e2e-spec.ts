
import request from "supertest";
import app from "../src/app";

describe("Tomato Live API E2E", () => {
  it("should return 200 for GET /health", async () => {
    const response = await request(app).get("/health");

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.message).toBe(
      "Tomato Live API is running"
    );
  });
});

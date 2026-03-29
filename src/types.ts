export interface PRWebhook {
  action: string;
  repository: {
    full_name: string;
  };
  pull_request: {
    state: string;
    number: number;
    diff_url: string;
    head: {
      sha: string;
    };
    // Add other fields if needed for future logic
  };
}

export interface LLMResponse {
  response: string;
}

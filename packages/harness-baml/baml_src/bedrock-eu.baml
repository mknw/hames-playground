// Optional transport for the Anthropic tier. Fixed Frankfurt source and EU profiles.
// Models, caps, retries and thinking mirror clients.baml; never fall back to direct API.
// Trust boundary: TLS to the fixed AWS-managed Frankfurt endpoint, plus AWS's
// EU contract and geographic profiles. Native BAML does NOT enforce redirect
// refusal (BoundaryML/baml#5300). Request-level refusal is separate follow-up work.
// AWS docs, source-region destination rows, verified 2026-12-07:
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-4-5.html
client<llm> BedrockEuSonnet5 {
  provider aws-bedrock
  options {
    endpoint_url "https://bedrock-runtime.eu-central-1.amazonaws.com"
    region env.ANTHROPIC_BEDROCK_REGION
    access_key_id env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID
    secret_access_key env.ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY
    session_token env.ANTHROPIC_BEDROCK_SESSION_TOKEN
    model "eu.anthropic.claude-sonnet-5"
    inference_configuration { max_tokens 32768 }
    allowed_role_metadata ["cache_control"]
  }
}

client<llm> BedrockEuSonnet46 {
  provider aws-bedrock
  options {
    endpoint_url "https://bedrock-runtime.eu-central-1.amazonaws.com"
    region env.ANTHROPIC_BEDROCK_REGION
    access_key_id env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID
    secret_access_key env.ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY
    session_token env.ANTHROPIC_BEDROCK_SESSION_TOKEN
    model "eu.anthropic.claude-sonnet-4-6"
    inference_configuration { max_tokens 16384 }
    allowed_role_metadata ["cache_control"]
  }
}

client<llm> BedrockEuSonnet5NoThink {
  provider aws-bedrock
  options {
    endpoint_url "https://bedrock-runtime.eu-central-1.amazonaws.com"
    region env.ANTHROPIC_BEDROCK_REGION
    access_key_id env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID
    secret_access_key env.ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY
    session_token env.ANTHROPIC_BEDROCK_SESSION_TOKEN
    model "eu.anthropic.claude-sonnet-5"
    inference_configuration { max_tokens 32768 }
    allowed_role_metadata ["cache_control"]
    additional_model_request_fields { thinking { type "disabled" } }
  }
}

client<llm> BedrockEuSonnet46NoThink {
  provider aws-bedrock
  options {
    endpoint_url "https://bedrock-runtime.eu-central-1.amazonaws.com"
    region env.ANTHROPIC_BEDROCK_REGION
    access_key_id env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID
    secret_access_key env.ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY
    session_token env.ANTHROPIC_BEDROCK_SESSION_TOKEN
    model "eu.anthropic.claude-sonnet-4-6"
    inference_configuration { max_tokens 16384 }
    allowed_role_metadata ["cache_control"]
    additional_model_request_fields { thinking { type "disabled" } }
  }
}

client<llm> BedrockEuHaiku45 {
  provider aws-bedrock
  retry_policy Constant
  options {
    endpoint_url "https://bedrock-runtime.eu-central-1.amazonaws.com"
    region env.ANTHROPIC_BEDROCK_REGION
    access_key_id env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID
    secret_access_key env.ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY
    session_token env.ANTHROPIC_BEDROCK_SESSION_TOKEN
    model "eu.anthropic.claude-haiku-4-5-20251001-v1:0"
    inference_configuration { max_tokens 16384 }
  }
}

client<llm> RouterBedrockEu {
  provider fallback
  options { strategy [BedrockEuHaiku45, BedrockEuSonnet5] }
}
client<llm> ControllerBedrockEu {
  provider fallback
  options { strategy [BedrockEuSonnet5NoThink, BedrockEuSonnet46NoThink] }
}
client<llm> ActorBedrockEu {
  provider fallback
  options { strategy [BedrockEuSonnet5, BedrockEuSonnet46] }
}
client<llm> PlannerBedrockEu {
  provider fallback
  options { strategy [BedrockEuSonnet5, BedrockEuSonnet46] }
}
client<llm> CriticBedrockEu {
  provider fallback
  options { strategy [BedrockEuHaiku45, BedrockEuSonnet5] }
}
client<llm> SynthesizerBedrockEu {
  provider fallback
  options { strategy [BedrockEuSonnet5, BedrockEuHaiku45] }
}
// Separate role map entries deliberately preserve describe/screen separation.
client<llm> DescribeBedrockEu {
  provider fallback
  options { strategy [BedrockEuHaiku45] }
}

import type { OutreachRole } from "@/lib/outreach";

export const EXTENSION_MESSAGE_TEMPLATES = [
  {
    id: "data-engineer",
    role: "data-engineer",
    label: "Data Engineer - 1.5 years",
    subjects: [
      "Application for Data Engineer Opportunities",
      "Referral Request: Data Engineer Opportunities",
      "Data Engineer | 1.5 Years of Experience",
    ],
    body: `Hello,

I hope you are doing well.

I came across an opportunity for the {{job_title}} position at {{company_name}} and wanted to reach out regarding this opening.

I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer. My technical experience includes Python, SQL, PySpark, Databricks, Azure Data Factory, and building scalable ETL/ELT pipelines.

Job Details:
- Company: {{company_name}}
- Position: {{job_title}}
- Job ID: {{job_id}}
- Job URL: {{job_url}}

I would be grateful if you could consider referring me for this opportunity. I have attached my updated resume for your reference.

Thank you for your valuable time and support. I really appreciate your consideration.

Best regards,
Padavala Sai
Data Engineer
Phone: 8519960659
LinkedIn: https://www.linkedin.com/in/padavala-sai-707969259/`,
  },
  {
    id: "sde",
    role: "sde1",
    label: "Software Development Engineer (SDE-1) - 1.5 years",
    subjects: [
      "Application for SDE-1 Opportunities",
      "Referral Request: SDE-1 Opportunities",
      "Software Development Engineer (SDE-1) | 1.5 Years of Experience",
    ],
    body: `Hello,

I hope you are doing well.

I came across an opportunity for the {{job_title}} position at {{company_name}} and wanted to reach out regarding this opening.

I have nearly 1.5 years of experience and am currently working at Infosys as a Digital Specialist Programmer.

My technical experience includes Python, JavaScript, TypeScript, Node.js, REST APIs, SQL, and database management. I also have a strong foundation in Data Structures and Algorithms, problem-solving, and software engineering concepts.

Job Details:
- Company: {{company_name}}
- Position: {{job_title}}
- Job ID: {{job_id}}
- Job URL: {{job_url}}

I would be grateful if you could consider referring me for this opportunity. I have attached my updated resume for your reference.

Thank you for your valuable time and support. I really appreciate your consideration.

Best regards,
Padavala Sai
Software Engineer
Phone: 8519960659
LinkedIn: https://www.linkedin.com/in/padavala-sai/`,
  },
  {
    id: "ai-ml",
    role: "ai-ml",
    label: "AI/ML Engineer - 1.5+ years",
    subjects: [
      "Referral Request - AI/ML Engineer Opportunities | Immediate Joiner",
      "Application for AI/ML Engineer Opportunities",
      "AI/ML Engineer | 1.5+ Years of Experience",
    ],
    body: `Hi,

I hope you are doing well.

I am reaching out to explore potential AI/ML Engineer opportunities at your organization.

I have 1.5+ years of experience in Machine Learning and Computer Vision and am currently working as a Machine Learning Engineer at Track3D.

My technical expertise includes Python, PyTorch, Machine Learning, Deep Learning, Computer Vision, NLP, Transformers, Generative AI, Large Language Models (LLMs), RAG, Embedding Models, Vector Databases, LoRA Fine-tuning, FastAPI, and Docker.

I have hands-on experience in developing, fine-tuning, evaluating, and deploying AI/ML models and building end-to-end solutions for real-world applications.

I am actively seeking new opportunities and am available to join immediately.

I would be grateful if you could consider my profile for any relevant AI Engineer, Machine Learning Engineer, Generative AI Engineer, or Computer Vision Engineer openings at your organization.

I have attached my resume for your reference.

Thank you for your time and consideration. I look forward to hearing from you.

Best regards,
Jawahar Naidu Korada
AI/ML Engineer
+91-7989842980
jawaharnaidukorada2004@gmail.com
LinkedIn: https://www.linkedin.com/in/jawaharnaidu8/`,
  },
] as const satisfies readonly {
  id: string;
  role: OutreachRole;
  label: string;
  subjects: readonly string[];
  body: string;
}[];

export const MESSAGE_TEMPLATES = [
  {
    id: "data-engineer",
    role: "data-engineer",
    label: "Data Engineer - 1.5 years",
    subjects: [
      "Application for Data Engineer Opportunities",
      "Referral Request: Data Engineer Opportunities",
      "Data Engineer | 1.5 Years of Experience",
    ],
    body: `Hello,

I hope you are doing well.

I am reaching out to explore potential Data Engineer opportunities at your organization. I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer.

I have hands-on experience with Python, SQL, PySpark, Databricks, Azure Data Factory, and building ETL/ELT pipelines.

I would be grateful if you could let me know about any suitable openings or consider referring me for relevant opportunities. I have attached my updated resume for your reference.

Thank you for your time and support. I really appreciate your consideration.

Best regards,
Padavala Sai
Data Engineer
Phone: 8519960659
LinkedIn: https://www.linkedin.com/in/padavala-sai/`,
  },
  {
    id: "sde",
    role: "sde1",
    label: "Software Development Engineer (SDE-1) - 1.5 years",
    subjects: [
      "Application for SDE-1 Opportunities",
      "Referral Request: SDE-1 Opportunities",
      "Software Development Engineer (SDE-1) | 1.5 Years of Experience",
    ],
    body: `Hello,

I hope you are doing well.

I am reaching out to explore potential Software Development Engineer (SDE-1) opportunities at your organization. I have nearly 1.5 years of experience and am currently working at Infosys as a Digital Specialist Programmer.

I have hands-on experience with Python, JavaScript, TypeScript, Node.js, REST APIs, SQL, and database management. I also have a strong foundation in Data Structures and Algorithms, problem-solving, and software engineering concepts.

I would be grateful if you could let me know about any suitable openings or consider referring me for relevant opportunities. I have attached my updated resume for your reference.

Thank you for your time and support. I really appreciate your consideration.

Best regards,
Padavala Sai
Software Engineer
Phone: 8519960659
LinkedIn: https://www.linkedin.com/in/padavala-sai/`,
  },
  {
    id: "ai-ml",
    role: "ai-ml",
    label: "AI/ML Engineer - 1.5+ years",
    subjects: [
      "Referral Request – AI/ML Engineer Opportunities | Immediate Joiner",
      "Application for AI/ML Engineer Opportunities",
      "AI/ML Engineer | 1.5+ Years of Experience",
    ],
    body: EXTENSION_MESSAGE_TEMPLATES[2].body,
  },
] as const satisfies readonly {
  id: string;
  role: OutreachRole;
  label: string;
  subjects: readonly string[];
  body: string;
}[];

export type MessageTemplateId = (typeof MESSAGE_TEMPLATES)[number]["id"];

export function getTemplateForRole(role: OutreachRole) {
  const template = EXTENSION_MESSAGE_TEMPLATES.find((item) => item.role === role);
  if (!template) throw new Error(`No outreach template is configured for role "${role}".`);
  return template;
}

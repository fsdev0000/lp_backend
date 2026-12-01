import { CmsPageStatus } from '@prisma/client';
import { prisma } from '../../../utils/prisma';
import {
  CmsPageInput,
  CmsSectionInput,
  CmsTestimonialInput,
  CmsFaqInput,
  CmsNavigationMenuInput,
  CmsSiteSettingInput,
} from '../validation/cms.validation';

/** CMS texts belong to leadersperformance.ae (cmsAuth): their Activity log entries carry that brand. */
const CMS_AUDIT_METADATA = { workspace: 'leaders_performance' };

export class CmsRepository {
  // --- Pages & Sections ---

  public async findPublishedPageBySlug(slug: string) {
    return prisma.cmsPage.findFirst({
      where: {
        slug,
        status: CmsPageStatus.PUBLISHED,
      },
      include: {
        sections: {
          where: { isEnabled: true },
          orderBy: { order: 'asc' },
        },
      },
    });
  }

  public async findPageBySlug(slug: string) {
    return prisma.cmsPage.findUnique({
      where: { slug },
      include: {
        sections: {
          orderBy: { order: 'asc' },
        },
      },
    });
  }

  public async findAllPages(status?: CmsPageStatus) {
    return prisma.cmsPage.findMany({
      where: status ? { status } : undefined,
      select: {
        id: true,
        slug: true,
        title: true,
        status: true,
        version: true,
        seoTitle: true,
        updatedAt: true,
        publishedAt: true,
        _count: {
          select: { sections: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  public async upsertPage(input: CmsPageInput) {
    const existing = await prisma.cmsPage.findUnique({
      where: { slug: input.slug },
    });

    if (existing) {
      return prisma.cmsPage.update({
        where: { slug: input.slug },
        data: {
          title: input.title,
          description: input.description,
          status: input.status ? (input.status as CmsPageStatus) : existing.status, // Fix 2c: Preserve status
          version: existing.version + 1,
          seoTitle: input.seoTitle,
          metaDescription: input.metaDescription,
          keywords: input.keywords,
          ogImage: input.ogImage,
          ogType: input.ogType,
          canonicalUrl: input.canonicalUrl,
          schemaJson: input.schemaJson as any,
        },
        include: { sections: true },
      });
    }

    return prisma.cmsPage.create({
      data: {
        slug: input.slug,
        title: input.title,
        description: input.description,
        status: (input.status as CmsPageStatus) || CmsPageStatus.DRAFT,
        version: 1,
        seoTitle: input.seoTitle,
        metaDescription: input.metaDescription,
        keywords: input.keywords,
        ogImage: input.ogImage,
        ogType: input.ogType,
        canonicalUrl: input.canonicalUrl,
        schemaJson: input.schemaJson as any,
        publishedAt: input.status === 'PUBLISHED' ? new Date() : null,
      },
      include: { sections: true },
    });
  }

  public async upsertSection(pageId: string, section: CmsSectionInput) {
    return prisma.cmsPageSection.upsert({
      where: {
        pageId_sectionKey: {
          pageId,
          sectionKey: section.sectionKey,
        },
      },
      create: {
        pageId,
        sectionKey: section.sectionKey,
        sectionType: section.sectionType,
        order: section.order,
        isEnabled: section.isEnabled,
        content: section.content as any,
      },
      update: {
        sectionType: section.sectionType,
        order: section.order,
        isEnabled: section.isEnabled,
        content: section.content as any,
      },
    });
  }

  public async publishPage(slug: string) {
    const existing = await prisma.cmsPage.findUnique({ where: { slug } });
    const nextVersion = existing ? existing.version + 1 : 1; // Fix 2e: Increment version

    return prisma.cmsPage.update({
      where: { slug },
      data: {
        status: CmsPageStatus.PUBLISHED,
        version: nextVersion,
        publishedAt: new Date(),
      },
      include: {
        sections: {
          where: { isEnabled: true },
          orderBy: { order: 'asc' },
        },
      },
    });
  }

  public async deletePage(slug: string) {
    return prisma.cmsPage.delete({
      where: { slug },
    });
  }

  // --- Testimonials ---

  public async findTestimonials(category?: string, publishedOnly: boolean = true) {
    return prisma.cmsTestimonial.findMany({
      where: {
        ...(category ? { category } : {}),
        ...(publishedOnly ? { published: true } : {}),
      },
      orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
    });
  }

  public async upsertTestimonial(id: string | null, input: CmsTestimonialInput) {
    if (id) {
      return prisma.cmsTestimonial.update({
        where: { id },
        data: {
          name: input.name,
          role: input.role,
          company: input.company,
          avatarUrl: input.avatarUrl,
          shortText: input.shortText,
          fullText: input.fullText,
          category: input.category,
          order: input.order,
          isFeatured: input.isFeatured,
          published: input.published,
        },
      });
    }

    return prisma.cmsTestimonial.create({
      data: {
        name: input.name,
        role: input.role,
        company: input.company,
        avatarUrl: input.avatarUrl,
        shortText: input.shortText,
        fullText: input.fullText,
        category: input.category,
        order: input.order,
        isFeatured: input.isFeatured,
        published: input.published,
      },
    });
  }

  public async deleteTestimonial(id: string) {
    return prisma.cmsTestimonial.delete({ where: { id } });
  }

  // --- FAQs ---

  public async findFaqs(category?: string, publishedOnly: boolean = true) {
    return prisma.cmsFaq.findMany({
      where: {
        ...(category ? { category } : {}),
        ...(publishedOnly ? { published: true } : {}),
      },
      orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
    });
  }

  public async upsertFaq(id: string | null, input: CmsFaqInput) {
    if (id) {
      return prisma.cmsFaq.update({
        where: { id },
        data: {
          question: input.question,
          answer: input.answer,
          category: input.category,
          order: input.order,
          published: input.published,
        },
      });
    }

    return prisma.cmsFaq.create({
      data: {
        question: input.question,
        answer: input.answer,
        category: input.category,
        order: input.order,
        published: input.published,
      },
    });
  }

  public async deleteFaq(id: string) {
    return prisma.cmsFaq.delete({ where: { id } });
  }

  // --- Navigation Menus ---

  public async findNavigationMenu(location: string) {
    return prisma.cmsNavigationMenu.findUnique({
      where: { location },
    });
  }

  public async findAllNavigationMenus() {
    return prisma.cmsNavigationMenu.findMany();
  }

  public async upsertNavigationMenu(input: CmsNavigationMenuInput) {
    return prisma.cmsNavigationMenu.upsert({
      where: { location: input.location },
      create: {
        location: input.location,
        title: input.title,
        items: input.items as any,
      },
      update: {
        title: input.title,
        items: input.items as any,
      },
    });
  }

  // --- Site Settings ---

  public async findSiteSetting(key: string) {
    return prisma.cmsSiteSetting.findUnique({
      where: { key },
    });
  }

  public async findAllSiteSettings() {
    return prisma.cmsSiteSetting.findMany();
  }

  public async upsertSiteSetting(input: CmsSiteSettingInput) {
    return prisma.cmsSiteSetting.upsert({
      where: { key: input.key },
      create: {
        key: input.key,
        value: input.value as any,
      },
      update: {
        value: input.value as any,
      },
    });
  }

  // ============================================================================
  // CMS TEXTS & REVISIONS (Section 4)
  // ============================================================================

  public async getTextVersionConfig(locale: string = 'en') {
    const configKey = `cms_texts_version_${locale}`;
    const row = await prisma.systemConfig.findUnique({
      where: { key: configKey },
    });

    if (row && row.value) {
      try {
        return JSON.parse(row.value) as { version: number; publishedAt: string };
      } catch {}
    }

    return { version: 1, publishedAt: new Date().toISOString() };
  }

  public async updateTextVersionConfig(locale: string = 'en', nextVersion: number, publishedAt: string) {
    const configKey = `cms_texts_version_${locale}`;
    const payload = JSON.stringify({ version: nextVersion, publishedAt });
    await prisma.systemConfig.upsert({
      where: { key: configKey },
      create: { key: configKey, value: payload },
      update: { value: payload },
    });
  }

  public async findPublishedTexts(locale: string = 'en') {
    const rows = await prisma.cmsText.findMany({
      where: {
        locale,
        publishedValue: { not: null },
      },
      select: {
        key: true,
        publishedValue: true,
      },
      orderBy: { key: 'asc' },
    });

    const textsMap: Record<string, string> = {};
    for (const r of rows) {
      if (r.publishedValue !== null) {
        textsMap[r.key] = r.publishedValue;
      }
    }

    const versionConfig = await this.getTextVersionConfig(locale);

    return {
      version: versionConfig.version,
      publishedAt: versionConfig.publishedAt,
      texts: textsMap,
    };
  }

  public async findAllTexts(locale: string = 'en') {
    return prisma.cmsText.findMany({
      where: { locale },
      select: {
        key: true,
        hasDraft: true,
        draftValue: true,
        publishedValue: true,
        updatedBy: true,
        updatedAt: true,
        publishedBy: true,
        publishedAt: true,
      },
      orderBy: { key: 'asc' },
    });
  }

  public async upsertTextDraft(key: string, locale: string, value: string | null, actorEmail: string) {
    const existing = await prisma.cmsText.findUnique({
      where: { key_locale: { key, locale } },
    });

    const now = new Date();
    let textRow;

    if (existing) {
      textRow = await prisma.cmsText.update({
        where: { key_locale: { key, locale } },
        data: {
          hasDraft: true,
          draftValue: value,
          updatedBy: actorEmail,
          updatedAt: now,
        },
      });
    } else {
      textRow = await prisma.cmsText.create({
        data: {
          key,
          locale,
          hasDraft: true,
          draftValue: value,
          publishedValue: null,
          updatedBy: actorEmail,
          updatedAt: now,
        },
      });
    }

    // Add revision row and audit log in parallel
    await Promise.all([
      prisma.cmsTextRevision.create({
        data: {
          key,
          locale,
          value,
          action: 'SAVE_DRAFT',
          actorEmail,
          createdAt: now,
        },
      }),
      prisma.socialAuditLog
        .create({
          data: {
            actor: actorEmail,
            action: 'CMS_TEXT_DRAFT_SAVED',
            entity: `CmsText [${locale}] ${key}`,
            details: `Saved draft value: "${existing?.draftValue ?? 'none'}" -> "${value ?? 'null (original)'}"`,
            metadata: CMS_AUDIT_METADATA,
          },
        })
        .catch(() => {}),
    ]);

    return textRow;
  }

  public async discardTextDrafts(keys: string[], locale: string = 'en', actorEmail: string) {
    const now = new Date();
    let discardedCount = 0;

    for (const key of keys) {
      const existing = await prisma.cmsText.findUnique({
        where: { key_locale: { key, locale } },
      });

      if (!existing || !existing.hasDraft) continue;

      if (existing.publishedValue === null) {
        // If it was never published, delete the draft row entirely
        await prisma.cmsText.delete({
          where: { key_locale: { key, locale } },
        });
      } else {
        await prisma.cmsText.update({
          where: { key_locale: { key, locale } },
          data: {
            hasDraft: false,
            draftValue: null,
            updatedBy: actorEmail,
            updatedAt: now,
          },
        });
      }

      await Promise.all([
        prisma.cmsTextRevision.create({
          data: {
            key,
            locale,
            value: existing.publishedValue,
            action: 'DISCARD',
            actorEmail,
            createdAt: now,
          },
        }),
        prisma.socialAuditLog
          .create({
            data: {
              actor: actorEmail,
              action: 'CMS_TEXT_DRAFT_DISCARDED',
              entity: `CmsText [${locale}] ${key}`,
              details: `Discarded draft: "${existing.draftValue}" (reverted to published value: "${existing.publishedValue}")`,
              metadata: CMS_AUDIT_METADATA,
            },
          })
          .catch(() => {}),
      ]);

      discardedCount++;
    }

    return { discardedCount };
  }

  public async publishTextDrafts(keys: string[] | undefined, locale: string, actorEmail: string) {
    const now = new Date();
    const whereClause: any = {
      locale,
      hasDraft: true,
    };

    if (keys && keys.length > 0) {
      whereClause.key = { in: keys };
    }

    const pendingDrafts = await prisma.cmsText.findMany({
      where: whereClause,
    });

    const versionConfig = await this.getTextVersionConfig(locale);

    // No-op when nothing is pending: do not increment version
    if (pendingDrafts.length === 0) {
      return {
        version: versionConfig.version,
        publishedAt: versionConfig.publishedAt,
        publishedCount: 0,
      };
    }

    let publishedCount = 0;
    for (const draft of pendingDrafts) {
      // Publish exactly the draft that was read: a draft saved meanwhile (newer updatedAt or value) stays a draft
      // instead of being wiped.
      const { count } = await prisma.cmsText.updateMany({
        where: { id: draft.id, hasDraft: true, updatedAt: draft.updatedAt, draftValue: draft.draftValue },
        data: {
          publishedValue: draft.draftValue,
          hasDraft: false,
          draftValue: null,
          publishedBy: actorEmail,
          publishedAt: now,
          updatedAt: now,
        },
      });
      if (count === 0) continue;
      publishedCount++;

      await Promise.all([
        prisma.cmsTextRevision.create({
          data: {
            key: draft.key,
            locale,
            value: draft.draftValue,
            action: 'PUBLISH',
            actorEmail,
            createdAt: now,
          },
        }),
        prisma.socialAuditLog
          .create({
            data: {
              actor: actorEmail,
              action: 'CMS_TEXT_PUBLISHED',
              entity: `CmsText [${locale}] ${draft.key}`,
              details: `Published live text: "${draft.publishedValue ?? 'none'}" -> "${draft.draftValue ?? 'null (original)'}"`,
              metadata: CMS_AUDIT_METADATA,
            },
          })
          .catch(() => {}),
      ]);
    }

    if (publishedCount === 0) {
      return {
        version: versionConfig.version,
        publishedAt: versionConfig.publishedAt,
        publishedCount: 0,
      };
    }

    // Increment version only when at least one pending draft was published
    const publishedAtStr = now.toISOString();
    const nextVersion = await this.incrementTextVersion(locale, publishedAtStr);

    return {
      version: nextVersion,
      publishedAt: publishedAtStr,
      publishedCount,
    };
  }

  /**
   * Next text version of a locale, set with compare-and-set so two publishes at once never get the same number.
   */
  private async incrementTextVersion(locale: string, publishedAt: string): Promise<number> {
    const configKey = `cms_texts_version_${locale}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await prisma.systemConfig.findUnique({ where: { key: configKey } });
      let current = 1;
      if (row?.value) {
        try {
          current = Number(JSON.parse(row.value)?.version) || 1;
        } catch {}
      }
      const next = current + 1;
      const value = JSON.stringify({ version: next, publishedAt });

      if (!row) {
        try {
          await prisma.systemConfig.create({ data: { key: configKey, value } });
          return next;
        } catch {
          continue; // created by another publish meanwhile: read it again
        }
      }

      const { count } = await prisma.systemConfig.updateMany({
        where: { key: configKey, value: row.value },
        data: { value },
      });
      if (count === 1) return next;
    }
    throw new Error('Could not update the CMS text version: other publishes kept changing it. Try again.');
  }

  public async findTextHistory(key: string, locale: string = 'en') {
    return prisma.cmsTextRevision.findMany({
      where: { key, locale },
      select: {
        id: true,
        key: true,
        locale: true,
        value: true,
        action: true,
        actorEmail: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}

export const cmsRepository = new CmsRepository();
